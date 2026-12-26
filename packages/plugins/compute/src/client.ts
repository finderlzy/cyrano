// 计算端：经网络把计算交给计算容器。协议见 @cyrano/compute-agent/protocol。
// 只有这里知道计算容器在哪；上层插件拿到的都是“工作目录”“常驻进程”这样的说法，不碰地址。
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdir, rename, rm } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { basename, dirname, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import type {
  FileEntry,
  HealthMinimal,
  HealthResponse,
  ModelJobStatus,
  RunRequest,
  RunStatus,
  ServiceInfo,
  ServiceRequest,
  UploadProgress,
} from '@cyrano/compute-agent/protocol'
import {
  ErrorCodes,
  type ComputeModelStatus,
  type ComputeRunOptions,
  type ComputeRunResult,
  type ComputeServiceHandle,
  type ComputeServiceRequest,
  type ComputeStatus,
  type ComputeWorkspace,
  type LeaseHandle,
} from '@cyrano/shared'
import { AppError, currentTask, forwardScriptLine } from '@cyrano/server-util'
import { ProcessError } from '@cyrano/server-util/process'
import { ResourceRegistry, type ResourceProbe } from './resources'

/** 一次脚本运行里，模型下载最多占整步进度的多少；剩下的留给脚本自己报。 */
const MODEL_DOWNLOAD_SHARE = 0.25

/**
 * 把用户填的计算端地址拆成地址和口令：`https://xxx.trycloudflare.com#口令`，# 后面是口令。
 * 口令不进地址，所以不会跟着地址进日志和错误信息。
 */
export function parseComputeAddress(raw: string): { url: string; token: string | null } {
  const text = raw.trim()
  const cut = text.indexOf('#')
  const url = (cut < 0 ? text : text.slice(0, cut)).replace(/\/+$/, '')
  const token = cut < 0 ? '' : text.slice(cut + 1).trim()
  return { url, token: token || null }
}

export interface ComputeClientOptions {
  /** 计算容器的地址，例如 http://127.0.0.1:3300；后面可以接 #口令。 */
  url: string
  /** 测试用：每发一个请求调用一次。 */
  onRequest?: (method: string, path: string) => void
  /** 超过这个大小的文件分块上传，默认 50 MB。 */
  chunkThreshold?: number
  /** 分块上传时每块的大小，默认 32 MB。远程计算端前面的隧道对单个请求体有大小上限，块要比上限小得多。 */
  chunkSize?: number
  /** 一份文件上传里最多重试几次（断线、超时、偏移对不上都算），默认 4。 */
  uploadRetries?: number
  /** 重试前等多久，毫秒，默认 1000。 */
  retryDelayMs?: number
  /** 起常驻进程时每次长轮询状态最多等多久，毫秒，默认 20000。经隧道访问时要远小于 100 秒。 */
  serviceWaitMs?: number
  /** 资源租约。换计算端地址时要沿用，所以由外面给；不给就自己建一份（测试用）。 */
  resources?: ResourceRegistry
}

/** 计算容器连不上或答非所问。不是业务错误，任务里显示为 task_failed。 */
export class ComputeUnavailable extends Error {
  constructor(message: string, readonly details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ComputeUnavailable'
  }
}

interface Reply {
  status: number
  body: any
}

const offline = (url: string, error: string | null, access: ComputeStatus['access'] = null): ComputeStatus => ({
  url,
  reachable: false,
  access,
  gpu: false,
  gpuStatus: null,
  concurrency: 1,
  environments: {},
  services: {},
  error,
})

// 摘要按文件的大小和修改时间记住，同一个文件不重复算。
const digests = new Map<string, string>()

export async function fileDigest(file: string): Promise<string> {
  const info = statSync(file)
  const key = `${file}:${info.size}:${info.mtimeMs}`
  const known = digests.get(key)
  if (known) return known
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  const digest = hash.digest('hex')
  digests.set(key, digest)
  return digest
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

export class ComputeClient {
  /** 计算容器的地址，不含口令。 */
  readonly url: string
  private readonly token: string | null
  private current: ComputeStatus
  private readonly onRequest?: ComputeClientOptions['onRequest']
  private readonly chunkThreshold: number
  private readonly chunkSize: number
  private readonly uploadRetries: number
  private readonly retryDelayMs: number
  private readonly serviceWaitMs: number
  readonly resources: ResourceRegistry

  constructor(options: ComputeClientOptions) {
    const parsed = parseComputeAddress(options.url)
    this.url = parsed.url
    this.token = parsed.token
    this.onRequest = options.onRequest
    this.chunkThreshold = options.chunkThreshold ?? 50 * 1024 * 1024
    this.chunkSize = options.chunkSize ?? 32 * 1024 * 1024
    this.uploadRetries = options.uploadRetries ?? 4
    this.retryDelayMs = options.retryDelayMs ?? 1000
    this.serviceWaitMs = options.serviceWaitMs ?? 20_000
    this.current = offline(this.url, '还没有连接过计算容器')
    this.resources = options.resources ?? new ResourceRegistry({ probe: this.probe() })
  }

  /** 资源租约对账和清理要问、要动计算端的几件事。 */
  probe(): ResourceProbe {
    return {
      services: async () => {
        const status = await this.refresh()
        if (!status.reachable) throw new ComputeUnavailable(status.error ?? '连不上计算容器')
        return Object.entries(status.services)
          .filter(([, service]) => service.status !== 'stopped')
          .map(([name]) => name)
      },
      stopService: (name) => this.stopService(name),
      workspaces: async () => {
        const reply = await this.call('GET', '/health', undefined, 5000)
        const list = (reply.body as { workspaces?: Array<{ id: string; processes: number }> } | null)?.workspaces
        return (list ?? []).filter((item) => item.processes > 0).map((item) => item.id)
      },
      deleteWorkspace: async (id, data) => {
        // 工作区在别的计算端上（地址换过了）就不动，这边没有它。
        if (typeof data.url === 'string' && data.url !== this.url) return
        await this.call('DELETE', `/workspaces/${id}`)
      },
    }
  }

  status(): ComputeStatus {
    return this.current
  }

  available(environment: string): boolean {
    return this.current.reachable && this.current.environments[environment]?.available === true
  }

  concurrency(): number {
    return this.current.concurrency
  }

  async refresh(): Promise<ComputeStatus> {
    try {
      const reply = await this.call('GET', '/health', undefined, 5000)
      if (reply.status !== 200) throw new ComputeUnavailable(`计算容器返回 ${reply.status}`)
      const minimal = reply.body as Partial<HealthMinimal>
      if (minimal?.auth === 'required' || minimal?.auth === 'denied') {
        this.current = offline(this.url, minimal.auth === 'required' ? '计算端需要口令' : '计算端的口令不对', minimal.auth)
        return this.current
      }
      const health = reply.body as HealthResponse
      this.current = {
        url: this.url,
        reachable: true,
        access: health.auth === 'ok' ? 'ok' : 'none',
        gpu: health.gpu,
        gpuStatus: health.gpuStatus ?? null,
        concurrency: health.concurrency,
        environments: health.environments,
        services: Object.fromEntries(health.services.map((item) => [item.name, { id: item.id, status: item.status }])),
        error: null,
      }
      // 常驻服务在跑就给它的租约续约；租约靠这个轮询活着。
      this.resources.observeServices(health.services.filter((item) => item.status !== 'stopped').map((item) => item.name))
    } catch (error) {
      this.current = offline(this.url, error instanceof Error ? error.message : String(error))
    }
    return this.current
  }

  // 检查只在计算端启动时做一次，所以这里只是隔一会儿问一次，直到状态不再是 checking。
  async waitGpuChecked(options: { timeoutMs?: number; signal?: AbortSignal; intervalMs?: number } = {}): Promise<ComputeStatus> {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000)
    const interval = options.intervalMs ?? 1000
    while (this.current.reachable && this.current.gpuStatus?.state === 'checking' && Date.now() < deadline) {
      if (options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
      await new Promise((done) => setTimeout(done, Math.min(interval, Math.max(0, deadline - Date.now()))))
      await this.refresh()
    }
    return this.current
  }

  async withWorkspace<T>(fn: (workspace: ComputeWorkspace) => Promise<T>): Promise<T> {
    const created = this.expect(await this.call('POST', '/workspaces'), 201)
    const id = created.id as string
    // 工作区何时删由租约决定：放开租约时删，租约到期没人续约也删。
    let lease: LeaseHandle
    try {
      lease = await this.resources.acquire({ kind: 'workspace', id }, { label: '计算端工作区', data: { url: this.url } })
    } catch (error) {
      // 没登记上（例如任务刚好在这时取消）：工作区已经建了，这里删掉，不留给计算端去清。
      await this.call('DELETE', `/workspaces/${id}`).catch(() => undefined)
      throw error
    }
    this.noteCompute({ url: this.url, workspace: id, run: null })
    try {
      return await fn(this.workspace(id, lease))
    } finally {
      await lease.release()
    }
  }

  // 把计算端的地址、工作区号、运行编号记进当前任务（存库），不在任务里就不记。
  private noteCompute(patch: Record<string, unknown>): void {
    const scope = currentTask()
    if (!scope) return
    scope.note('compute', { ...(scope.notes().compute as Record<string, unknown> | undefined), ...patch })
  }

  async cache(file: string): Promise<string> {
    const digest = await fileDigest(file)
    const known = await this.call('GET', `/cache/${digest}`)
    if (known.status === 200) return known.body.path as string
    const put = await this.send('PUT', `/cache/${digest}?name=${encodeURIComponent(basename(file))}`, createReadStream(file), {
      'content-length': String(statSync(file).size),
    })
    return this.expect(put, 201).path as string
  }

  async models(): Promise<ComputeModelStatus[]> {
    return this.expect(await this.call('GET', '/models'), 200).models as ComputeModelStatus[]
  }

  async ensureModels(
    refs: string[],
    options: { onLine?: (line: string) => void; onProgress?: (fraction: number) => void; signal?: AbortSignal; workspace?: string } = {},
  ): Promise<void> {
    if (!refs.length) return
    if (options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
    const started = this.expect(await this.call('POST', '/models/ensure', options.workspace ? { refs, workspace: options.workspace } : { refs }), 201)
    const path = `/models/jobs/${started.id as string}`
    let since = 0
    for (;;) {
      if (options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
      const status = this.expect(await this.call('GET', `${path}?since=${since}&wait=1000`, undefined, 60_000), 200) as ModelJobStatus
      for (const line of status.lines) options.onLine?.(line)
      options.onProgress?.(status.progress)
      since = status.next
      if (status.status === 'done') return
      if (status.status === 'failed') {
        throw new AppError(502, ErrorCodes.modelDownloadFailed, status.error ?? '模型下载失败', { models: refs })
      }
    }
  }

  async ensureService(request: ComputeServiceRequest): Promise<ComputeServiceHandle> {
    const { models, ...rest } = request
    await this.ensureModels(models ?? [])
    const body: ServiceRequest = { ...rest }
    const info = await this.startService(body)
    this.current.services[info.name] = { id: info.id, status: info.status }
    const base = `/services/${encodeURIComponent(info.name)}`
    return {
      id: info.id,
      url: `${this.url}${base}/http`,
      headers: this.authHeaders(),
      uploadFile: async (file) => {
        const digest = await fileDigest(file)
        const known = await this.call('GET', `${base}/files/${digest}`)
        if (known.status === 200) return known.body.path as string
        const put = await this.send('PUT', `${base}/files/${digest}?name=${encodeURIComponent(basename(file))}`, createReadStream(file), {
          'content-length': String(statSync(file).size),
        })
        return this.expect(put, 201).path as string
      },
    }
  }

  // 起常驻进程：POST 立即返回，之后长轮询状态，直到就绪、失败或超时。
  // 不让一个请求等完整个冷启动：经 Cloudflare 隧道时 100 秒没响应的请求会被掐断，每次长轮询最多等 serviceWaitMs。
  // 总共最多等的时长和原来单个请求的超时一样；失败时按计算端记下的状态码和响应体报错，和原来同步返回时一样。
  private async startService(body: ServiceRequest): Promise<ServiceInfo> {
    const waitMs = (body.startTimeoutMs ?? 180_000) + 10_000
    const deadline = Date.now() + waitMs
    let info = this.expect(await this.call('POST', '/services', body), 200) as ServiceInfo
    const path = `/services/${encodeURIComponent(body.name)}`
    for (;;) {
      if (info.status === 'running') return info
      if (info.status === 'stopped') {
        const failure = info.failure ?? { status: 502, error: { code: 'service_failed', message: '常驻进程没能启动', details: { log: info.log ?? [] } } }
        this.expect({ status: failure.status, body: failure.error }, 200)
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new ComputeUnavailable(`连不上计算容器 ${this.url}：常驻进程 ${Math.round(waitMs / 1000)} 秒内没有就绪`, { url: this.url })
      }
      const asked = Date.now()
      const wait = Math.min(this.serviceWaitMs, left)
      info = this.expect(await this.call('GET', `${path}?wait=${wait}`, undefined, wait + 30_000), 200) as ServiceInfo
      // 对面没有按 wait 等就回了（还在启动），歇一下再问，免得空转。
      if (info.status === 'starting' && Date.now() - asked < Math.min(wait, 100)) await sleep(100)
    }
  }

  async stopService(name: string): Promise<void> {
    const reply = await this.call('DELETE', `/services/${encodeURIComponent(name)}`)
    if (reply.status !== 204 && reply.status !== 404) this.expect(reply, 204)
    const known = this.current.services[name]
    if (known) known.status = 'stopped'
  }

  // ---- 工作目录 ----

  private workspace(id: string, lease: LeaseHandle): ComputeWorkspace {
    const base = `/workspaces/${id}`
    const filePath = (path: string) => `${base}/files/${path.split('/').map(encodeURIComponent).join('/')}`
    const put = async (path: string, body: Readable | Buffer, digest: string, size: number, template?: boolean) => {
      const headers: Record<string, string> = { 'x-sha256': digest, 'content-length': String(size) }
      if (template) headers['x-template'] = '1'
      this.expect(await this.send('PUT', filePath(path), body, headers), 201)
    }
    const download = async (path: string, file: string) => {
      await mkdir(dirname(file), { recursive: true })
      const partial = `${file}.download`
      await this.receive(filePath(path), partial)
      await rename(partial, file)
    }
    const list = async (dir = '') => {
      const reply = this.expect(await this.call('GET', `${base}/files?dir=${encodeURIComponent(dir)}`), 200)
      return reply.files as FileEntry[]
    }

    return {
      upload: async (path, file, options = {}) => {
        const size = statSync(file).size
        if (size <= this.chunkThreshold) {
          await put(path, createReadStream(file), await fileDigest(file), size, options.template)
          options.onProgress?.(1)
          return
        }
        await this.putChunked(filePath(path), file, size, await fileDigest(file), options)
      },
      write: async (path, content, options = {}) => {
        const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
        await put(path, data, sha(data), data.length, options.template)
      },
      uploadDir: async (path, dir, options = {}) => {
        for (const file of walk(dir)) {
          const rel = relative(dir, file)
          if (options.exclude?.(rel)) continue
          await put(`${path}/${rel}`, createReadStream(file), await fileDigest(file), statSync(file).size)
        }
      },
      linkCached: async (path, file) => {
        await this.cache(file)
        this.expect(await this.call('POST', `${base}/links`, { path, sha256: await fileDigest(file) }), 201)
      },
      run: (options) => this.run(base, options, lease),
      list,
      download,
      downloadDir: async (dir, target) => {
        const fetched: string[] = []
        for (const entry of await list(dir)) {
          const rel = dir ? relative(dir, entry.path) : entry.path
          const file = join(target, rel)
          if (existsSync(file) && statSync(file).size === entry.size) continue
          await download(entry.path, file)
          fetched.push(rel)
        }
        return fetched
      },
    }
  }

  // 分块上传：每块追加在已收下的内容之后，最后一块带上总大小和摘要让计算端整体校验。
  // 一块失败（断线、超时）就问计算端收到了多少，从那里接着传；偏移对不上时也照它报的大小对齐。
  private async putChunked(
    target: string,
    file: string,
    size: number,
    digest: string,
    options: { template?: boolean; onProgress?: (fraction: number) => void },
  ): Promise<void> {
    let offset = 0
    let failures = 0
    // 失败一次：超过次数就把原因抛出去，否则等一会儿，再问计算端已经收到多少。
    const retry = async (error: unknown) => {
      failures += 1
      if (failures > this.uploadRetries) throw error
      await sleep(this.retryDelayMs)
      try {
        const known = this.expect(await this.call('GET', `${target}?partial=1`), 200) as UploadProgress
        if (known.complete && known.size === size) offset = size
        else if (known.size <= size) offset = known.size
      } catch {
        // 问不到就按原来的偏移再试，对不上时计算端会报它的大小。
      }
    }
    while (offset < size) {
      const end = Math.min(offset + this.chunkSize, size)
      const headers: Record<string, string> = { 'content-length': String(end - offset) }
      if (end === size) {
        headers['x-total-size'] = String(size)
        headers['x-sha256'] = digest
        if (options.template) headers['x-template'] = '1'
      }
      let reply: Reply
      try {
        reply = await this.send('PUT', `${target}?offset=${offset}`, createReadStream(file, { start: offset, end: end - 1 }), headers)
      } catch (error) {
        if (!(error instanceof ComputeUnavailable)) throw error
        await retry(error)
        continue
      }
      if (reply.status === 409 && reply.body?.code === 'offset_mismatch') {
        const have = Number(reply.body.details?.size)
        await retry(new ComputeUnavailable('上传的偏移量与计算容器对不上', { status: 409, have }))
        if (Number.isSafeInteger(have) && have >= 0 && have <= size) offset = have
        continue
      }
      this.expect(reply, end === size ? 201 : 200)
      offset = end
      options.onProgress?.(offset / size)
    }
    options.onProgress?.(1)
  }

  private async run(base: string, options: ComputeRunOptions, lease: LeaseHandle): Promise<ComputeRunResult> {
    if (options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
    if (options.models?.length) {
      // 在工作目录里跑时，把工作目录 id 带给计算端。
      // 下载可能比工作目录的存活时间还久，不带的话下载期间工作目录会被当成没人要而清掉。
      const workspace = /^\/workspaces\/([^/]+)$/.exec(base)?.[1]
      // 模型下载占这一步的前四分之一，脚本占剩下的：下载和脚本各有各的百分比，进度条只按整步走。
      await this.ensureModels(options.models, {
        onLine: options.onLine,
        onProgress: (fraction) => options.onProgress?.(fraction * MODEL_DOWNLOAD_SHARE),
        signal: options.signal,
        workspace,
      })
    }
    const body: RunRequest = {
      environment: options.environment,
      script: options.script,
      args: options.args,
      vars: options.vars,
      cwd: options.cwd,
    }
    const started = this.expect(await this.call('POST', `${base}/runs`, body), 201)
    const runId = started.id as string
    const runPath = `${base}/runs/${runId}`
    // 运行编号记在租约和任务记录里，不只留在这个函数的局部变量里。
    lease.update({ run: runId })
    this.noteCompute({ run: runId })
    let aborted = false
    const cancel = () => {
      aborted = true
      void this.call('POST', `${runPath}/cancel`).catch(() => undefined)
    }
    options.signal?.addEventListener('abort', cancel, { once: true })
    // 有模型下载时才把脚本的进度缩到后一段；没有模型就原样报。
    const scriptProgress = options.models?.length
      ? (fraction: number) => MODEL_DOWNLOAD_SHARE + fraction * (1 - MODEL_DOWNLOAD_SHARE)
      : (fraction: number) => fraction
    try {
      let since = 0
      for (;;) {
        const status = this.expect(await this.call('GET', `${runPath}?since=${since}&wait=1000`, undefined, 60_000), 200) as RunStatus
        for (const line of status.lines) {
          if (!line.trim()) continue
          options.onLine && !/^progress [\d.]+$/.test(line.trim()) && options.onLine(line)
          forwardScriptLine(line, {
            progress: (fraction) => options.onProgress?.(scriptProgress(fraction)),
            log: () => undefined,
          })
        }
        since = status.next
        if (status.status === 'exited') {
          if (aborted || options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
          return { code: status.code ?? -1, stdout: status.stdout ?? '', stderr: status.stderr ?? '' }
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', cancel)
    }
  }

  // ---- HTTP ----

  // 计算容器的业务错误：环境不可用换成前后端接口里的 environment_not_ready，其余都不是用户能处理的。
  private expect(reply: Reply, status: number): any {
    if (reply.status === status) return reply.body
    const code = reply.body?.code
    if (reply.status === 401) {
      throw new ComputeUnavailable(reply.body?.message ?? '计算端口令不对', { status: 401, code: 'unauthorized' })
    }
    if (code === 'environment_unavailable') {
      const name = reply.body?.details?.environment
      throw AppError.conflict(`计算容器里的环境“${name}”不可用`, ErrorCodes.environmentNotReady, {
        environment: name,
        reason: reply.body?.details?.reason ?? null,
      })
    }
    throw new ComputeUnavailable(reply.body?.message ?? `计算容器返回 ${reply.status}`, {
      status: reply.status,
      code: code ?? null,
      details: reply.body?.details ?? null,
    })
  }

  private call(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<Reply> {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const headers: Record<string, string> = {}
    if (data) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(data.length)
    }
    return this.send(method, path, data, headers, timeoutMs)
  }

  /** 带口令的请求头；没有口令就是空的。 */
  authHeaders(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {}
  }

  private open(method: string, path: string, headers: Record<string, string>, timeoutMs: number) {
    this.onRequest?.(method, path.split('?')[0]!)
    headers = { ...headers, ...this.authHeaders() }
    const target = new URL(`${this.url}${path}`)
    const requester = target.protocol === 'https:' ? httpsRequest : httpRequest
    const req = requester(target, { method, headers, timeout: timeoutMs })
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      req.on('response', resolve)
      req.on('timeout', () => req.destroy(new Error(`计算容器 ${Math.round(timeoutMs / 1000)} 秒没有响应`)))
      req.on('error', (error) =>
        reject(new ComputeUnavailable(`连不上计算容器 ${this.url}：${error.message}`, { url: this.url })),
      )
    })
    return { req, response }
  }

  private async send(
    method: string,
    path: string,
    body: Readable | Buffer | undefined,
    headers: Record<string, string>,
    timeoutMs = 30 * 60_000,
  ): Promise<Reply> {
    const { req, response } = this.open(method, path, headers, timeoutMs)
    if (body === undefined) req.end()
    else if (Buffer.isBuffer(body)) req.end(body)
    else body.pipe(req)
    const res = await response
    const chunks: Buffer[] = []
    for await (const chunk of res) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = { message: text }
    }
    return { status: res.statusCode ?? 0, body: parsed }
  }

  private async receive(path: string, file: string): Promise<void> {
    const { req, response } = this.open('GET', path, {}, 30 * 60_000)
    req.end()
    const res = await response
    if (res.statusCode !== 200) {
      const chunks: Buffer[] = []
      for await (const chunk of res) chunks.push(chunk as Buffer)
      throw new ComputeUnavailable(`从计算容器取文件失败：${path}`, { status: res.statusCode })
    }
    try {
      await pipeline(res, createWriteStream(file))
    } catch (error) {
      await rm(file, { force: true })
      throw error
    }
  }
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  const result: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) result.push(...walk(full))
    else if (info.isFile()) result.push(full)
  }
  return result
}
