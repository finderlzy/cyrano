// 计算容器里接收计算任务的程序。接口见 protocol.ts。
//
// 三样东西：
// 一、临时工作目录：每个任务一个，输入传进来，脚本在里面跑，输出取回去，用完就删；长时间没人访问也会删。
// 二、模型缓存：按内容摘要存的大文件（宿主传来的权重），和按需下载的模型（见 models.ts）；这是唯一会留下来的东西。
// 三、常驻进程：按名字唯一，起好才返回；请求经这里转发，空闲到时自动停下。
//
// 脚本只能看到计算容器这一侧的路径：参数、环境变量和标了模板的文件里，占位符都换成这里的目录。
// 启动时先按环境清单复制数据目录（见 environments.ts 的 copyEnvironmentData），再开始接任务。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs'
import { link, mkdir, readFile, rename, rm, stat, symlink, truncate, writeFile, copyFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { spawnManaged, type ExitInfo, type ManagedProcess } from '@cyrano/server-util/process'
import { detectGpu, type GpuDetectOptions } from './gpu'
import { copyEnvironmentData, environmentHealth, processEnv, type EnvironmentSpec } from './environments'
import { ModelDownloadError, ModelStore, parseRef, type ModelStoreOptions } from './models'
import {
  AgentErrorCodes,
  type AgentError,
  type AuditEntry,
  type FileEntry,
  type GpuStatus,
  type HealthMinimal,
  type HealthResponse,
  type ModelJobStatus,
  type RunRequest,
  type RunStatus,
  type ServiceInfo,
  type ServiceRequest,
} from './protocol'

export interface AgentConfig {
  host: string
  port: number
  /** 临时工作目录和常驻进程的临时目录放这里。 */
  workDir: string
  /** 模型缓存。 */
  cacheDir: string
  /** 只读的预置缓存（布局同 cacheDir），主缓存没有的模型文件从这里用，见 models.ts。 */
  seedDir?: string
  environments: Record<string, EnvironmentSpec>
  /** 直接指定显卡能不能用（CYRANO_COMPUTE_GPU）：给了就不检测；不给就自己检测。 */
  gpu?: boolean
  /** 显卡检测的细节（驱动目录、文件系统根、检查函数），测试用。 */
  gpuDetect?: GpuDetectOptions
  /** 口令（CYRANO_COMPUTE_TOKEN）。设了，除 /health 外的请求都要带 Authorization: Bearer <口令>；不设就不认证。 */
  token?: string
  /** 能同时跑几个任务，默认 1。 */
  concurrency?: number
  /** 工作目录多久没人访问就删（宿主没了，任务也就没人要了），默认一分钟。 */
  workspaceTtlMs?: number
  /** 多久查一次空闲和过期，默认一秒。 */
  idleSweepMs?: number
  /** 显卡还在检查时，起进程最多等多久，默认一分钟。 */
  gpuWaitMs?: number
  /** 停进程时等它自己退出多久，默认十秒。 */
  stopGraceMs?: number
  /** 模型下载的细节（来源地址、重试），测试用。 */
  models?: Pick<ModelStoreOptions, 'endpoints' | 'attempts' | 'retryDelayMs' | 'logIntervalMs' | 'fetch'>
}

export interface Agent {
  readonly url: string
  /** 显卡检测做完后兑现，给出最终状态（启动日志和测试用；/health 不用等它）。 */
  readonly gpuSettled: Promise<GpuStatus>
  close(): Promise<void>
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

const notFound = (what: string) => new HttpError(404, AgentErrorCodes.notFound, `${what}不存在`)
const badRequest = (message: string) => new HttpError(400, AgentErrorCodes.invalidRequest, message)

// 出错时回的状态码和响应体；常驻进程后台启动失败时也照此记下，轮询方拿到的和原来同步返回的一样。
function errorReply(error: unknown): { status: number; error: AgentError } {
  if (error instanceof HttpError) return { status: error.status, error: { code: error.code, message: error.message, details: error.details } }
  return { status: 500, error: { code: 'internal_error', message: error instanceof Error ? error.message : String(error) } }
}

// 相对路径落在 base 里面才放行。
function inside(base: string, rel: string): string {
  if (!rel || isAbsolute(rel) || rel.includes('\0')) throw badRequest(`路径不合法：${rel}`)
  const target = normalize(join(base, rel))
  const back = relative(base, target)
  if (!back || back.startsWith('..') || isAbsolute(back) || back.split(sep).includes('..')) {
    throw badRequest(`路径不能跑出目录：${rel}`)
  }
  return target
}

const SHA = /^[0-9a-f]{64}$/

function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(workspace|source|port|service)\}\}/g, (all, key: string) => values[key] ?? all)
}

// 口令对不对。先各自取摘要再比，长度不同也耗时一样，不泄露口令的长度和前缀。
function tokenMatches(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? ''
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  const digest = (text: string) => createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(given), digest(token)) && given.length > 0
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status)
    res.end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const text = (await readBody(req)).toString('utf8').trim()
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw badRequest('请求体不是合法的 JSON')
  }
}

// 把请求体写进文件，边写边算摘要；给了摘要就核对，对不上删掉。
async function receiveFile(req: IncomingMessage, file: string, expected: string | undefined): Promise<string> {
  await mkdir(dirname(file), { recursive: true })
  const partial = `${file}.part-${randomBytes(4).toString('hex')}`
  const hash = createHash('sha256')
  req.on('data', (chunk: Buffer) => hash.update(chunk))
  try {
    await pipeline(req, createWriteStream(partial))
  } catch (error) {
    await rm(partial, { force: true })
    throw error
  }
  const digest = hash.digest('hex')
  if (expected && digest !== expected) {
    await rm(partial, { force: true })
    throw new HttpError(400, AgentErrorCodes.digestMismatch, '文件内容与摘要对不上', { expected, actual: digest })
  }
  await rename(partial, file)
  return digest
}

/**
 * 收一块续传的文件内容，追加到“文件名.part-upload”。
 * offset 必须正好等于已收下的大小，对不上就拒绝并告诉客户端已有多少，客户端据此从那里接着传。
 * 一块没收完就断了，退回到这块之前的大小，不留半块。
 * 给了 total 且收满时，校验整个文件的大小和摘要，通过才改成正式文件名；返回是否已收齐。
 */
async function receiveChunk(
  req: IncomingMessage,
  file: string,
  offset: number,
  finish: { total?: number; sha256?: string },
): Promise<{ size: number; complete: boolean }> {
  await mkdir(dirname(file), { recursive: true })
  const partial = `${file}.part-upload`
  const have = existsSync(partial) ? statSync(partial).size : 0
  if (offset !== have) {
    throw new HttpError(409, AgentErrorCodes.offsetMismatch, '偏移量与已收到的大小对不上', { size: have })
  }
  try {
    await pipeline(req, createWriteStream(partial, { flags: offset === 0 ? 'w' : 'a' }))
  } catch (error) {
    if (offset === 0) await rm(partial, { force: true })
    else await truncate(partial, offset).catch(() => undefined)
    throw error
  }
  const size = statSync(partial).size
  if (finish.total === undefined || size < finish.total) return { size, complete: false }
  const reject = async (message: string, details: Record<string, unknown>, code: string) => {
    await rm(partial, { force: true })
    throw new HttpError(400, code, message, details)
  }
  if (size > finish.total) await reject('收到的内容比声明的总大小多', { total: finish.total, size }, AgentErrorCodes.invalidRequest)
  if (finish.sha256) {
    const hash = createHash('sha256')
    await pipeline(createReadStream(partial), hash)
    const actual = hash.digest('hex')
    if (actual !== finish.sha256) {
      await reject('文件内容与摘要对不上', { expected: finish.sha256, actual }, AgentErrorCodes.digestMismatch)
    }
  }
  await rename(partial, file)
  return { size, complete: true }
}

function listFiles(base: string, dir: string): FileEntry[] {
  const start = dir ? inside(base, dir) : base
  if (!existsSync(start)) return []
  const result: FileEntry[] = []
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name)
      const info = statSync(full)
      if (info.isDirectory()) walk(full)
      else if (info.isFile() && !name.includes('.part-')) result.push({ path: relative(base, full), size: info.size })
    }
  }
  walk(start)
  return result
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * 环境根目录的“影子”：dir 里为根目录下的每一项建一个符号链接。
 * 脚本在这里运行，按相对路径找得到环境自带的文件（GSV 的脚本就是这样找底模和配置的），
 * 而写到工作目录的东西（GSV 会在工作目录里写临时文件）落在这个目录里，环境本身保持只读。
 */
async function shadowOf(root: string, dir: string): Promise<string> {
  if (existsSync(dir)) return dir
  await mkdir(dir, { recursive: true })
  for (const name of readdirSync(root)) await symlink(join(root, name), join(dir, name))
  return dir
}
const newId = () => randomBytes(6).toString('hex')

// ---- 一次运行 ----

const MAX_LINES = 20_000

class Run {
  readonly lines: string[] = []
  /** lines[0] 是第几行：太多时丢掉最前面的。 */
  base = 0
  exit: ExitInfo | null = null
  private readonly waiters = new Set<() => void>()
  process!: ManagedProcess

  constructor(readonly id: string) {}

  push(line: string): void {
    this.lines.push(line)
    if (this.lines.length > MAX_LINES) {
      this.lines.shift()
      this.base += 1
    }
    this.wake()
  }

  finish(exit: ExitInfo): void {
    this.exit = exit
    this.wake()
  }

  private wake(): void {
    for (const waiter of this.waiters) waiter()
    this.waiters.clear()
  }

  async wait(since: number, ms: number): Promise<void> {
    if (this.exit || this.base + this.lines.length > since || ms <= 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        resolve()
      }
      this.waiters.add(done)
    })
  }

  status(since: number): RunStatus {
    const from = Math.max(0, since - this.base)
    const body: RunStatus = {
      id: this.id,
      status: this.exit ? 'exited' : 'running',
      code: this.exit?.code ?? null,
      signal: this.exit?.signal ?? null,
      lines: this.lines.slice(from),
      next: this.base + this.lines.length,
    }
    if (this.exit) Object.assign(body, this.process.output())
    return body
  }
}

// 一次模型下载：日志按行存着，调用方长轮询取。
class ModelJob {
  readonly lines: string[] = []
  status: ModelJobStatus['status'] = 'running'
  error?: string
  progress = 0
  touched = Date.now()
  private readonly waiters = new Set<() => void>()

  constructor(readonly id: string) {}

  push(line: string): void {
    this.lines.push(line)
    if (this.lines.length > MAX_LINES) this.lines.shift()
    this.wake()
  }

  setProgress(fraction: number): void {
    this.progress = Math.min(1, Math.max(0, fraction))
    this.wake()
  }

  finish(error?: string): void {
    this.status = error ? 'failed' : 'done'
    if (!error) this.progress = 1
    if (error) this.error = error
    this.wake()
  }

  private wake(): void {
    for (const waiter of this.waiters) waiter()
    this.waiters.clear()
  }

  async wait(since: number, ms: number): Promise<void> {
    if (this.status !== 'running' || this.lines.length > since || ms <= 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        resolve()
      }
      this.waiters.add(done)
    })
  }

  snapshot(since: number): ModelJobStatus {
    return {
      id: this.id,
      status: this.status,
      lines: this.lines.slice(since),
      next: this.lines.length,
      progress: this.progress,
      ...(this.error ? { error: this.error } : {}),
    }
  }
}

interface Workspace {
  id: string
  dir: string
  runs: Map<string, Run>
  touched: number
  /** 正在处理的请求数；有请求在传文件、等进度时不算没人访问。 */
  inflight: number
}

interface Service {
  info: ServiceInfo
  dir: string
  port: number
  process: ManagedProcess | null
  inflight: number
  lastActive: number
  log: string[]
  /** 停下时触发，让后台还在等显卡的启动立刻放弃。 */
  halted: AbortController
  /** 后台的启动过程，关闭计算端时等它收尾。 */
  launch: Promise<void> | null
}

export async function startAgent(config: AgentConfig): Promise<Agent> {
  const workspaces = new Map<string, Workspace>()
  const services = new Map<string, Service>()
  const audit: AuditEntry[] = []
  const ttl = config.workspaceTtlMs ?? 60_000
  const grace = config.stopGraceMs ?? 10_000
  // 显卡检测在后台做，不拖慢启动；结果出来前状态是 checking，gpu 为 false。
  const gpuDetection = detectGpu(config.environments, { ...config.gpuDetect, override: config.gpu })
  const gpuWaitMs = config.gpuWaitMs ?? 60_000
  let closed = false

  // 起进程前等显卡检查做完：检查中起的进程会按 CPU 跑，之后也换不回来。
  // 最多等 gpuWaitMs，超时就按当时的结果起；返回要写进进程日志的说明，没等或等到了就是 null。
  // 只有起进程的接口调它，上传、/health、模型下载都不等。
  // signal 触发时不再等（常驻进程在等的时候被停掉了）。
  const waitForGpu = async (signal?: AbortSignal): Promise<string | null> => {
    if (gpuDetection.status().state !== 'checking') return null
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), gpuWaitMs)
    })
    const aborted = new Promise<'aborted'>((resolve) => signal?.addEventListener('abort', () => resolve('aborted'), { once: true }))
    const result = await Promise.race([gpuDetection.settled.then(() => 'settled' as const), timeout, aborted])
    clearTimeout(timer)
    if (result !== 'timeout') return null
    return `显卡检查等了 ${Math.round(gpuWaitMs / 1000)} 秒还没做完，按当时的结果（${gpuDetection.status().state}）起进程，可能会用 CPU 跑`
  }

  await mkdir(config.workDir, { recursive: true })
  await mkdir(config.cacheDir, { recursive: true })
  await copyEnvironmentData(config.environments)
  const models = new ModelStore({ cacheDir: config.cacheDir, seedDir: config.seedDir, environments: config.environments, ...config.models })
  await models.link()
  const modelJobs = new Map<string, ModelJob>()

  const record = (entry: Omit<AuditEntry, 'at'>) => {
    audit.push({ at: new Date().toISOString(), ...entry })
    if (audit.length > 5000) audit.shift()
  }

  const environment = (name: string): EnvironmentSpec => {
    const spec = config.environments[name]
    const health = environmentHealth(spec)
    if (!spec || !health.available) {
      throw new HttpError(409, AgentErrorCodes.environmentUnavailable, `环境“${name}”不可用`, { environment: name, reason: health.reason })
    }
    return spec
  }

  const workspaceOf = (id: string): Workspace => {
    const ws = workspaces.get(id)
    if (!ws) throw notFound('工作目录')
    ws.touched = Date.now()
    return ws
  }

  const destroyWorkspace = async (ws: Workspace) => {
    workspaces.delete(ws.id)
    await Promise.all([...ws.runs.values()].map((run) => run.process.stop(grace)))
    await rm(ws.dir, { recursive: true, force: true })
  }

  const cachePath = (digest: string): string | null => {
    const dir = join(config.cacheDir, digest)
    if (!existsSync(dir)) return null
    const name = readdirSync(dir).find((item) => !item.includes('.part-'))
    return name ? join(dir, name) : null
  }

  // ---- 常驻进程 ----

  const stopService = async (service: Service) => {
    const child = service.process
    // 一开始停就标成已停：停下要等几秒，这期间再来要服务的会拉起新的，转发的请求直接得到“已经停下”，
    // 不会被交给正在退出的进程而失败两次。
    service.info.status = 'stopped'
    service.halted.abort()
    // 进程还没起时目录可能正在准备，由后台的启动看到 stopped 后自己删，这里删会和它抢。
    if (!child) return
    await child.stop(grace)
    await rm(service.dir, { recursive: true, force: true })
  }

  // 起常驻进程不在请求里等：经 Cloudflare 隧道访问时，100 秒没有响应的请求会被掐断，
  // 而等显卡检查加冷启动可能超过这个时长。所以 POST 只做检查、登记一个 starting 的服务就返回，
  // 下面这段在后台把它拉起来，调用方轮询 GET /services/{name}。
  // 失败时把原来同步启动会回的状态码和响应体记进 info.failure 再停下，调用方据此还原原来的报错。
  const launchService = async (
    service: Service,
    request: ServiceRequest,
    spec: EnvironmentSpec,
    script: string,
    files: Array<readonly [string, string]>,
  ): Promise<void> => {
    const gpuNote = await waitForGpu(service.halted.signal)
    if (gpuNote) service.log.push(gpuNote)
    // 等显卡、准备目录期间被停掉（DELETE 或计算端关闭）就不再起进程。
    if (service.info.status !== 'starting') return
    const { dir } = service
    await mkdir(join(dir, 'tmp'), { recursive: true })
    for (const [file, text] of files) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, text)
    }
    const port = await freePort()
    service.port = port
    const values = { port: String(port), service: dir, source: spec.root }
    const args = (request.args ?? []).map((arg) => fill(arg, values))
    const vars = Object.fromEntries(Object.entries(request.vars ?? {}).map(([key, value]) => [key, fill(value, values)]))
    const { env, visible } = processEnv(spec, { home: dir, tmp: join(dir, 'tmp'), vars, driverDir: gpuDetection.driverDir() })
    const argv = [spec.python, '-s', '-u', script, ...args]
    const cwd = await shadowOf(spec.root, join(dir, 'source'))
    if (service.info.status !== 'starting') {
      await rm(dir, { recursive: true, force: true })
      return
    }
    record({ kind: 'service', environment: request.environment, argv, cwd, vars: visible })

    const child = spawnManaged(argv[0]!, argv.slice(1), {
      cwd,
      env,
      graceMs: grace,
      onLine: (line) => {
        service.log.push(line)
        if (service.log.length > 200) service.log.shift()
      },
    })
    service.process = child
    void child.exited.then((exit) => {
      service.info.exitCode = exit.code
      // 启动阶段退出由下面的等待循环带着原因标成停下；这里先标的话，轮询方会看到没有原因的 stopped。
      if (service.info.status !== 'starting') service.info.status = 'stopped'
      void rm(dir, { recursive: true, force: true })
    })

    const deadline = Date.now() + (request.startTimeoutMs ?? 180_000)
    const failed = (message: string) =>
      failService(service, new HttpError(502, AgentErrorCodes.serviceFailed, message, {
        exitCode: service.info.exitCode ?? null,
        log: service.log.slice(-40),
      }))
    while (child.running) {
      const ready = await new Promise<boolean>((resolve) => {
        const probe = httpRequest({ host: '127.0.0.1', port, path: request.readyPath, method: 'GET', timeout: 2000 }, (res) => {
          res.resume()
          resolve((res.statusCode ?? 500) < 500)
        })
        probe.on('error', () => resolve(false))
        probe.on('timeout', () => probe.destroy())
        probe.end()
      })
      // 已被停掉的不再标成 running：停下要等几秒，这期间探测可能还通。
      if (ready && child.running && service.info.status === 'starting') {
        service.info.status = 'running'
        service.lastActive = Date.now()
        return
      }
      if (Date.now() > deadline) return failed(`常驻进程 ${Math.round((request.startTimeoutMs ?? 180_000) / 1000)} 秒内没有就绪`)
      await sleep(100)
    }
    await child.exited
    return failed('常驻进程没能启动')
  }

  // 先记下失败原因再停：stopService 一开始就标成 stopped，轮询方看到 stopped 时原因已经在了。
  const failService = async (service: Service, error: unknown) => {
    service.info.failure = errorReply(error)
    await stopService(service)
  }

  const ensureService = (request: ServiceRequest): ServiceInfo => {
    if (!request.name || !/^[a-z0-9-]+$/.test(request.name)) throw badRequest('常驻进程的名字只能是小写字母、数字和连字符')
    // 已在跑或正在起的，直接回它此刻的状态，不再起第二个。
    const existing = services.get(request.name)
    if (existing && existing.info.status !== 'stopped') {
      existing.lastActive = Date.now()
      existing.info.idleMs = request.idleMs
      return { ...existing.info }
    }
    // 请求本身的错（环境不可用、脚本或文件路径不对）当场报，和原来一样是 409、400。
    const spec = environment(request.environment)
    if (typeof request.script?.builtin !== 'string') throw badRequest('常驻进程只能跑环境自带的脚本')
    const script = inside(spec.root, request.script.builtin)
    const id = newId()
    const dir = join(config.workDir, `svc-${request.name}-${id}`)
    const files = Object.entries(request.files ?? {}).map(([path, text]) => [inside(dir, path), text] as const)
    const service: Service = {
      info: {
        name: request.name,
        id,
        environment: request.environment,
        status: 'starting',
        startedAt: new Date().toISOString(),
        idleMs: request.idleMs,
      },
      dir,
      port: 0,
      process: null,
      inflight: 0,
      lastActive: Date.now(),
      log: [],
      halted: new AbortController(),
      launch: null,
    }
    services.set(request.name, service)
    service.launch = launchService(service, request, spec, script, files).catch(async (error: unknown) => {
      // 进程起来之前出的错：目录归启动过程管，删掉再记失败。
      if (!service.process) await rm(dir, { recursive: true, force: true })
      await failService(service, error)
    })
    return { ...service.info }
  }

  const serviceOf = (name: string): Service => {
    const service = services.get(name)
    if (!service) throw notFound('常驻进程')
    return service
  }

  const proxy = (service: Service, path: string, req: IncomingMessage, res: ServerResponse) => {
    if (service.info.status !== 'running') {
      return send(res, 503, { code: AgentErrorCodes.serviceStopped, message: '常驻进程已经停下', details: { name: service.info.name } })
    }
    service.inflight += 1
    service.lastActive = Date.now()
    const done = () => {
      service.inflight -= 1
      service.lastActive = Date.now()
    }
    const headers = { ...req.headers }
    delete headers.host
    // 口令只给计算端自己用，不转给常驻进程。
    delete headers.authorization
    const upstream = httpRequest(
      { host: '127.0.0.1', port: service.port, path, method: req.method, headers },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers)
        response.pipe(res)
        response.on('end', done)
        response.on('error', done)
      },
    )
    upstream.on('error', (error) => {
      done()
      if (!res.headersSent) send(res, 503, { code: AgentErrorCodes.serviceStopped, message: '常驻进程没有响应', details: { reason: error.message } })
      else res.destroy()
    })
    req.pipe(upstream)
  }

  // ---- 路由 ----

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://agent')
    const raw = url.pathname.split('/').filter(Boolean)
    let parts: string[]
    try {
      parts = raw.map((part) => decodeURIComponent(part))
    } catch {
      throw badRequest('地址不合法')
    }
    const method = req.method ?? 'GET'
    const [head, id, sub, ...rest] = parts

    // 设了口令就先认证。/health 例外：不带或带错只回最少的信息，让对面分得清“连不上”“口令不对”和“正常”。
    const token = config.token || undefined
    const authorized = !token || tokenMatches(req, token)
    const isHealth = method === 'GET' && head === 'health' && parts.length === 1
    if (!authorized && !isHealth) {
      throw new HttpError(401, AgentErrorCodes.unauthorized, req.headers.authorization ? '口令不对' : '需要口令')
    }

    if (isHealth) {
      if (!authorized) {
        const minimal: HealthMinimal = { version: 1, online: true, auth: req.headers.authorization ? 'denied' : 'required' }
        return send(res, 200, minimal)
      }
      const environments = Object.fromEntries(
        Object.entries(config.environments).map(([name, spec]) => [name, environmentHealth(spec)]),
      )
      const gpuStatus = gpuDetection.status()
      const body: HealthResponse = {
        version: 1,
        gpu: gpuStatus.state === 'ready',
        gpuStatus,
        concurrency: config.concurrency ?? 1,
        environments,
        services: [...services.values()].map((service) => ({ ...service.info })),
        ...(token ? { auth: 'ok' as const } : {}),
      }
      return send(res, 200, body)
    }

    if (head === 'models') {
      if (method === 'GET' && parts.length === 1) return send(res, 200, { models: models.status() })
      if (method === 'POST' && id === 'ensure' && parts.length === 2) {
        const body = await readJsonBody<{ refs?: unknown; workspace?: unknown }>(req)
        if (!Array.isArray(body.refs) || body.refs.some((ref) => typeof ref !== 'string')) throw badRequest('要给 refs（模型引用的数组）')
        const refs = body.refs as string[]
        // 引用不对当场报错，不等下载时才发现。
        try {
          for (const ref of refs) models.filesOf(parseRef(ref))
        } catch (error) {
          throw badRequest((error as Error).message)
        }
        // 为某个工作目录下载时，下载期间算这个工作目录在用。
        // 客户端轮询的是下载任务，不碰工作目录；不这样算，大模型下载久了工作目录会被清掉。
        // 成功、失败都要放回去，否则这个工作目录永远不过期。
        let owner: Workspace | undefined
        if (body.workspace !== undefined) {
          if (typeof body.workspace !== 'string') throw badRequest('workspace 要是工作目录的 id')
          owner = workspaceOf(body.workspace)
          owner.inflight += 1
        }
        const release = () => {
          if (!owner) return
          owner.inflight -= 1
          owner.touched = Date.now()
        }
        const job = new ModelJob(newId())
        modelJobs.set(job.id, job)
        void models.ensure(refs, { onLine: (line) => job.push(line), onProgress: (fraction) => job.setProgress(fraction) }).then(
          () => {
            release()
            job.finish()
          },
          (error: unknown) => {
            release()
            job.finish(error instanceof ModelDownloadError || error instanceof Error ? error.message : String(error))
          },
        )
        return send(res, 201, { id: job.id })
      }
      if (method === 'GET' && id === 'jobs' && parts.length === 3) {
        const job = modelJobs.get(sub ?? '')
        if (!job) throw notFound('下载任务')
        const since = Number(url.searchParams.get('since') ?? 0) || 0
        const wait = Math.min(30_000, Number(url.searchParams.get('wait') ?? 0) || 0)
        job.touched = Date.now()
        await job.wait(since, wait)
        return send(res, 200, job.snapshot(since))
      }
    }

    if (method === 'GET' && head === 'audit' && parts.length === 1) return send(res, 200, { entries: audit })

    if (head === 'workspaces') {
      if (method === 'POST' && parts.length === 1) {
        const wsId = newId()
        const dir = join(config.workDir, `ws-${wsId}`)
        await mkdir(join(dir, '.tmp'), { recursive: true })
        workspaces.set(wsId, { id: wsId, dir, runs: new Map(), touched: Date.now(), inflight: 0 })
        return send(res, 201, { id: wsId })
      }
      const ws = workspaceOf(id ?? '')
      ws.inflight += 1
      res.on('close', () => {
        ws.inflight -= 1
        ws.touched = Date.now()
      })
      if (method === 'DELETE' && parts.length === 2) {
        await destroyWorkspace(ws)
        return send(res, 204)
      }
      if (sub === 'files') {
        if (method === 'GET' && rest.length === 0) {
          return send(res, 200, { files: listFiles(ws.dir, url.searchParams.get('dir') ?? '') })
        }
        const target = inside(ws.dir, rest.join('/'))
        const template = async () => {
          if (req.headers['x-template'] !== '1') return
          const text = fill(await readFile(target, 'utf8'), { workspace: ws.dir })
          await writeFile(target, text)
          record({ kind: 'template', text })
        }
        // 续传：已收下多少，供客户端断线后接着传。
        if (method === 'GET' && url.searchParams.has('partial')) {
          const partial = `${target}.part-upload`
          if (existsSync(partial)) return send(res, 200, { size: statSync(partial).size, complete: false })
          // 最后一块的响应丢了、文件其实已经收齐的情况：告诉客户端已经完成。
          if (existsSync(target) && statSync(target).isFile()) return send(res, 200, { size: statSync(target).size, complete: true })
          return send(res, 200, { size: 0, complete: false })
        }
        if (method === 'PUT' && url.searchParams.has('offset')) {
          const offset = Number(url.searchParams.get('offset'))
          if (!Number.isSafeInteger(offset) || offset < 0) throw badRequest('offset 要是非负整数')
          const totalHeader = req.headers['x-total-size']
          const total = totalHeader === undefined ? undefined : Number(totalHeader)
          if (total !== undefined && !(Number.isSafeInteger(total) && total >= 0)) throw badRequest('x-total-size 要是非负整数')
          const sha256 = req.headers['x-sha256'] as string | undefined
          const received = await receiveChunk(req, target, offset, { total, sha256 })
          if (!received.complete) return send(res, 200, { path: rest.join('/'), size: received.size, complete: false })
          await template()
          return send(res, 201, { path: rest.join('/'), size: (await stat(target)).size, complete: true })
        }
        if (method === 'PUT') {
          const expected = req.headers['x-sha256'] as string | undefined
          await receiveFile(req, target, expected)
          await template()
          return send(res, 201, { path: rest.join('/'), size: (await stat(target)).size })
        }
        if (method === 'GET') {
          if (!existsSync(target) || !statSync(target).isFile()) throw notFound('文件')
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': statSync(target).size })
          await pipeline(createReadStream(target), res)
          return
        }
      }
      if (sub === 'links' && method === 'POST' && rest.length === 0) {
        const body = await readJsonBody<{ path?: string; sha256?: string }>(req)
        if (!body.path || !body.sha256 || !SHA.test(body.sha256)) throw badRequest('要给 path 和 sha256')
        const cached = cachePath(body.sha256)
        if (!cached) throw new HttpError(404, AgentErrorCodes.notCached, '模型缓存里没有这个文件', { sha256: body.sha256 })
        const target = inside(ws.dir, body.path)
        await mkdir(dirname(target), { recursive: true })
        await rm(target, { force: true })
        await link(cached, target).catch(() => copyFile(cached, target))
        return send(res, 201, { path: body.path })
      }
      if (sub === 'runs') {
        if (method === 'POST' && rest.length === 0) {
          const body = await readJsonBody<RunRequest>(req)
          if (typeof body.environment !== 'string' || !body.script) throw badRequest('要给 environment 和 script')
          const spec = environment(body.environment)
          let script: string
          if ('builtin' in body.script && typeof body.script.builtin === 'string') script = inside(spec.root, body.script.builtin)
          else if ('path' in body.script && typeof body.script.path === 'string') script = inside(ws.dir, body.script.path)
          else throw badRequest('script 要给 builtin 或 path')
          // 等待期间这个工作目录算在用：上面的 inflight 到请求结束才放回。
          const gpuNote = await waitForGpu()
          const values = { workspace: ws.dir, source: spec.root }
          const args = (body.args ?? []).map((arg) => fill(String(arg), values))
          const vars = Object.fromEntries(Object.entries(body.vars ?? {}).map(([key, value]) => [key, fill(String(value), values)]))
          const cwd = body.cwd === 'source' ? await shadowOf(spec.root, join(ws.dir, '.source')) : ws.dir
          const { env, visible } = processEnv(spec, { home: ws.dir, tmp: join(ws.dir, '.tmp'), vars, driverDir: gpuDetection.driverDir() })
          const argv = [spec.python, '-s', '-u', script, ...args]
          record({ kind: 'run', environment: body.environment, argv, cwd, vars: visible })
          const run = new Run(newId())
          if (gpuNote) run.push(gpuNote)
          run.process = spawnManaged(argv[0]!, argv.slice(1), {
            cwd,
            env,
            graceMs: grace,
            maxOutput: 64 * 1024,
            onLine: (line) => run.push(line),
          })
          void run.process.exited.then((exit) => run.finish(exit))
          ws.runs.set(run.id, run)
          return send(res, 201, { id: run.id })
        }
        const run = ws.runs.get(rest[0] ?? '')
        if (!run) throw notFound('运行')
        if (method === 'GET' && rest.length === 1) {
          const since = Number(url.searchParams.get('since') ?? 0) || 0
          const wait = Math.min(30_000, Number(url.searchParams.get('wait') ?? 0) || 0)
          await run.wait(since, wait)
          ws.touched = Date.now()
          return send(res, 200, run.status(since))
        }
        if (method === 'POST' && rest.length === 2 && rest[1] === 'cancel') {
          await run.process.stop(grace)
          await run.process.exited
          await sleep(0)
          return send(res, 200, run.status(run.base + run.lines.length))
        }
      }
    }

    if (head === 'cache' && id && SHA.test(id) && parts.length === 2) {
      if (method === 'GET' || method === 'HEAD') {
        const path = cachePath(id)
        if (!path) throw new HttpError(404, AgentErrorCodes.notCached, '模型缓存里没有这个文件')
        return send(res, 200, { path })
      }
      if (method === 'PUT') {
        const name = basename(url.searchParams.get('name') || 'file')
        const existing = cachePath(id)
        if (existing) {
          req.resume()
          return send(res, 201, { path: existing })
        }
        const target = join(config.cacheDir, id, name)
        try {
          await receiveFile(req, target, id)
        } catch (error) {
          await rm(join(config.cacheDir, id), { recursive: true, force: true })
          throw error
        }
        return send(res, 201, { path: target })
      }
    }

    if (head === 'services') {
      if (method === 'POST' && parts.length === 1) return send(res, 200, ensureService(await readJsonBody<ServiceRequest>(req)))
      const service = serviceOf(id ?? '')
      if (method === 'GET' && parts.length === 2) {
        // 带 wait 是长轮询：还在启动就最多等这么久（不超过 30 秒），状态一变当场回。
        // 一变就回，调用方才能在空闲计时开始后立刻拿到 running，不会因为轮询间隔比空闲时长还长而错过。
        const wait = Math.min(30_000, Number(url.searchParams.get('wait') ?? 0) || 0)
        const until = Date.now() + wait
        while (service.info.status === 'starting' && Date.now() < until) await sleep(50)
        return send(res, 200, { ...service.info, log: service.log.slice(-40) })
      }
      if (method === 'DELETE' && parts.length === 2) {
        await stopService(service)
        return send(res, 204)
      }
      if (sub === 'files' && rest.length === 1 && SHA.test(rest[0]!)) {
        const dir = join(service.dir, 'files', rest[0]!)
        if (method === 'GET') {
          const name = existsSync(dir) ? readdirSync(dir).find((item) => !item.includes('.part-')) : undefined
          if (!name || service.info.status !== 'running') throw notFound('临时文件')
          return send(res, 200, { path: join(dir, name) })
        }
        if (method === 'PUT') {
          if (service.info.status !== 'running') {
            throw new HttpError(503, AgentErrorCodes.serviceStopped, '常驻进程已经停下')
          }
          const target = join(dir, basename(url.searchParams.get('name') || 'file'))
          await receiveFile(req, target, rest[0])
          return send(res, 201, { path: target })
        }
      }
      if (sub === 'http') {
        const raw = url.pathname.split('/').slice(4).join('/')
        return proxy(service, `/${raw}${url.search}`, req, res)
      }
    }

    throw notFound('接口')
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const { status, error: body } = errorReply(error)
      req.resume()
      if (!res.headersSent) send(res, status, body)
      else res.destroy()
    })
  })
  server.requestTimeout = 0
  server.headersTimeout = 60_000

  // 空闲的常驻进程停下，过期的工作目录删掉。
  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const service of services.values()) {
      if (service.info.status === 'running' && service.inflight === 0 && now - service.lastActive > service.info.idleMs) {
        void stopService(service)
      }
    }
    for (const ws of workspaces.values()) {
      if (ws.inflight === 0 && now - ws.touched > ttl) void destroyWorkspace(ws)
    }
    // 结束了又一直没人来取的下载任务，过一阵就丢掉。
    for (const job of modelJobs.values()) if (job.status !== 'running' && now - job.touched > 10 * 60_000) modelJobs.delete(job.id)
  }, config.idleSweepMs ?? 1000)
  sweeper.unref()

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => resolve())
  })
  const address = server.address() as AddressInfo
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host

  return {
    url: `http://${host}:${address.port}`,
    gpuSettled: gpuDetection.settled.then(() => gpuDetection.status()),
    async close() {
      if (closed) return
      closed = true
      clearInterval(sweeper)
      models.close()
      await Promise.all([...services.values()].map(stopService))
      await Promise.all([...services.values()].map((service) => service.launch))
      await Promise.all([...workspaces.values()].map(destroyWorkspace))
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
