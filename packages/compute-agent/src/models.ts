// 模型的按需下载与缓存。
//
// 模型不进镜像：第一次用到时下到缓存卷，之后一直用。
// 每个模型有一份清单（文件、大小、校验值）和几处候选来源；下载按单个文件进行，只下任务要用的那几个。
//
// 位置：缓存卷里 models/<环境>/<模型>/ 下，脚本要的路径（环境根目录里）用符号链接指过去；
// 开发时本机的模型直接挂在环境根目录里，已经在的就不下，也不建链接。
// 来源先按速度排：50 MB 以上的文件正式下载前，每处来源取开头 2 MB 计时，快的先试。
// 一个文件失败（连不上、不存在、大小或校验值不对）就换下一处。
// 下载先写 .part 临时文件，断了再来时从已有的字节接着下（Range），校验通过后才改成正式名；
// 同一个文件同时有几个任务要，只下一次，其余的等它。
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, statSync } from 'node:fs'
import { mkdir, rename, rm, symlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { spawn } from 'node:child_process'
import { createInflateRaw } from 'node:zlib'

export type ModelSite = 'modelscope' | 'huggingface'

/** 一处候选来源。huggingface 会依次试 hf-mirror 和 huggingface.co。 */
export interface ModelSource {
  site: ModelSite
  /** 仓库名（组织/名字）。 */
  repo?: string
  /** 清单里第一级目录对应哪个仓库：识别模型每个目录是各自的仓库。目录不在表里，这处来源不适用。 */
  repos?: Record<string, string>
  /** 文件在仓库里的路径前缀（压缩包时是文件在包里的路径前缀）。 */
  prefix?: string
  /** 来源是仓库里的一个 zip 包：只按需读出包里的这个文件，不下整个包。 */
  archive?: string
}

export interface ModelFileSpec {
  /** 相对模型目录。 */
  path: string
  size: number
  sha256: string
}

export interface ModelSpec {
  title: string
  /** 在环境根目录里的位置；file 为真时它就是那一个文件的位置。 */
  path: string
  file?: boolean
  sources: ModelSource[]
  /** 按用途分组：组名对应一批文件（或目录）的相对路径；任务按组要模型，不下用不到的。 */
  groups?: Record<string, string[]>
  files: ModelFileSpec[]
}

export interface ModelEnvironment {
  root: string
  models?: Record<string, ModelSpec>
}

/** 各站点的地址，测试换成本地的假服务器。 */
export interface ModelEndpoints {
  modelscope: string
  hfMirror: string
  huggingface: string
}

export const defaultEndpoints: ModelEndpoints = {
  modelscope: 'https://www.modelscope.cn',
  hfMirror: 'https://hf-mirror.com',
  huggingface: 'https://huggingface.co',
}

export interface Candidate {
  /** 日志里显示的站点名。 */
  label: string
  url: string
  /** 来源是 zip 包时包里的文件名。 */
  member?: string
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** 一个文件按顺序要试的所有地址。 */
export function candidatesFor(spec: ModelSpec, file: ModelFileSpec, endpoints: ModelEndpoints = defaultEndpoints): Candidate[] {
  const result: Candidate[] = []
  for (const source of spec.sources) {
    let repo = source.repo
    let inner = file.path
    if (source.repos) {
      const dir = file.path.split('/')[0]!
      repo = source.repos[dir]
      inner = file.path.slice(dir.length + 1)
    }
    if (!repo || (source.repos && !inner)) continue
    const path = source.archive ?? `${source.prefix ?? ''}${inner}`
    const member = source.archive ? `${source.prefix ?? ''}${file.path}` : undefined
    const sites =
      source.site === 'modelscope'
        ? [{ label: 'ModelScope', url: `${endpoints.modelscope}/models/${repo}/resolve/master/${encodePath(path)}` }]
        : [
            { label: 'hf-mirror', url: `${endpoints.hfMirror}/${repo}/resolve/main/${encodePath(path)}` },
            { label: 'huggingface', url: `${endpoints.huggingface}/${repo}/resolve/main/${encodePath(path)}` },
          ]
    for (const site of sites) result.push({ ...site, ...(member ? { member } : {}) })
  }
  return result
}

/** 一个模型引用：环境/模型，可以加 #组名 只要其中一组。 */
export interface ModelRef {
  env: string
  name: string
  group?: string
}

export function parseRef(text: string): ModelRef {
  const match = /^([^/#]+)\/([^/#]+)(?:#([^/#]+))?$/.exec(text)
  if (!match) throw new Error(`模型引用不合法：${text}`)
  return { env: match[1]!, name: match[2]!, ...(match[3] ? { group: match[3] } : {}) }
}

export interface ModelFileStatus {
  path: string
  size: number
  present: boolean
}

export interface ModelStatus {
  ref: string
  environment: string
  name: string
  title: string
  files: ModelFileStatus[]
  /** 各组的名字。 */
  groups: string[]
}

export class ModelDownloadError extends Error {
  constructor(
    message: string,
    readonly failures: string[],
  ) {
    super(message)
    this.name = 'ModelDownloadError'
  }
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
    this.name = 'HttpStatusError'
  }
}

class VerifyError extends Error {}

export interface ModelStoreOptions {
  /** 缓存卷根目录，模型放在它下面的 models/。 */
  cacheDir: string
  /**
   * 预置缓存：只读，布局和缓存一样（seedDir/models/<环境>/<模型>/...）。
   * 主缓存里没有的文件，它里面有且大小对就直接用：启动时在主缓存里建指向它的符号链接，不复制、不写它。
   */
  seedDir?: string
  environments: Record<string, ModelEnvironment>
  endpoints?: ModelEndpoints
  /** 同一个来源出错（不是 404 或校验不对）时重试几次，默认 2 次（共试 2 回）。 */
  attempts?: number
  /** 重试前等多久，毫秒，默认一秒。 */
  retryDelayMs?: number
  /** 进度日志最少隔多久一条，毫秒，默认两秒。 */
  logIntervalMs?: number
  /** 测试用：换掉取网页的函数。 */
  fetch?: typeof fetch
  /** 测速：文件不小于这个大小才测，默认 50 MB。 */
  speedTestMinBytes?: number
  /** 测速：每处来源取开头多少字节计时，默认 2 MB。 */
  speedTestBytes?: number
  /** 测速：每处来源最多等多久，超时算慢的，默认 10 秒。 */
  speedTestTimeoutMs?: number
}

interface InFlight {
  promise: Promise<void>
  listeners: Set<(line: string) => void>
  /** 每个文件下到多少字节，报给所有在等的调用方。 */
  byteListeners: Set<(done: number) => void>
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

// 测速的默认值：文件不小于 50 MB 才测；每处来源取开头 2 MB 计时；每处最多等 10 秒。
const SPEED_TEST_MIN_BYTES = 50 * 1024 * 1024
const SPEED_TEST_BYTES = 2 * 1024 * 1024
const SPEED_TEST_TIMEOUT_MS = 10_000

// 测速结果：timed 是用时（秒）；slow 是超时或出错，排在快的后面、仍可用；skip 是不测（不支持范围请求、zip 包），排最后。
type SpeedResult = { kind: 'timed'; seconds: number } | { kind: 'slow'; reason: string } | { kind: 'skip'; reason: string }

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes > 10 * 1024 * 1024 ? 0 : 1)} MB`

const inGroup = (entries: string[], path: string) => entries.some((entry) => path === entry || path.startsWith(`${entry}/`))

export class ModelStore {
  private readonly inflight = new Map<string, InFlight>()
  private readonly fetchFn: typeof fetch
  private readonly endpoints: ModelEndpoints
  private readonly closed = new AbortController()

  constructor(private readonly options: ModelStoreOptions) {
    this.fetchFn = options.fetch ?? fetch
    this.endpoints = options.endpoints ?? defaultEndpoints
  }

  close(): void {
    this.closed.abort()
  }

  /** 缓存里放这个模型的目录。 */
  modelDir(env: string, name: string): string {
    return join(this.options.cacheDir, 'models', env, name)
  }

  private spec(env: string, name: string): ModelSpec {
    const spec = this.options.environments[env]?.models?.[name]
    if (!spec) throw new Error(`没有这个模型：${env}/${name}`)
    return spec
  }

  /** 引用对应的文件；组不存在、模型不存在都抛错。 */
  filesOf(ref: ModelRef): ModelFileSpec[] {
    const spec = this.spec(ref.env, ref.name)
    if (!ref.group) return spec.files
    const entries = spec.groups?.[ref.group]
    if (!entries) throw new Error(`模型 ${ref.env}/${ref.name} 没有这一组：${ref.group}`)
    return spec.files.filter((file) => inGroup(entries, file.path))
  }

  // 缓存里的正式文件位置。
  private cachePath(env: string, name: string, file: ModelFileSpec): string {
    return join(this.modelDir(env, name), file.path)
  }

  // 预置缓存里的同一个文件（只读）；没有预置缓存就是 null。
  private seedFile(env: string, name: string, file: ModelFileSpec): string | null {
    if (!this.options.seedDir) return null
    return resolve(this.options.seedDir, 'models', env, name, file.path)
  }

  // 文件已经在哪：缓存里、预置缓存里，或者环境根目录里（开发时挂进来的）。大小对得上才算在。
  private locate(env: string, name: string, file: ModelFileSpec): string | null {
    const spec = this.spec(env, name)
    const environment = this.options.environments[env]!
    const rooted = spec.file ? join(environment.root, spec.path) : join(environment.root, spec.path, file.path)
    const seed = this.seedFile(env, name, file)
    for (const path of [this.cachePath(env, name, file), ...(seed ? [seed] : []), rooted]) {
      try {
        if (statSync(path).size === file.size) return path
      } catch {
        // 不在。
      }
    }
    return null
  }

  status(): ModelStatus[] {
    const result: ModelStatus[] = []
    for (const [env, environment] of Object.entries(this.options.environments)) {
      for (const [name, spec] of Object.entries(environment.models ?? {})) {
        result.push({
          ref: `${env}/${name}`,
          environment: env,
          name,
          title: spec.title,
          files: spec.files.map((file) => ({ path: file.path, size: file.size, present: this.locate(env, name, file) !== null })),
          groups: Object.keys(spec.groups ?? {}),
        })
      }
    }
    return result
  }

  /** 全部要下载的引用：每个有来源的模型一项。 */
  allRefs(): string[] {
    return this.status().map((item) => item.ref)
  }

  /**
   * 在环境根目录里建符号链接，指向缓存里的模型，脚本按原来的相对路径就能找到。
   * 那个位置已经有东西（开发时挂进来的模型）就不动。
   */
  async link(): Promise<string[]> {
    const linked: string[] = []
    for (const [env, environment] of Object.entries(this.options.environments)) {
      for (const [name, spec] of Object.entries(environment.models ?? {})) {
        const target = join(environment.root, spec.path)
        const source = spec.file ? this.cachePath(env, name, spec.files[0]!) : this.modelDir(env, name)
        try {
          for (const file of spec.files) await this.adoptSeed(env, name, file)
          const existing = lstatSyncOrNull(target)
          if (existing && !existing.isSymbolicLink()) continue
          await mkdir(spec.file ? dirname(source) : source, { recursive: true })
          await mkdir(dirname(target), { recursive: true })
          if (existing) await rm(target, { force: true })
          await symlink(source, target)
          linked.push(target)
        } catch (error) {
          console.error(`建模型链接 ${target} 失败：${(error as Error).message}`)
        }
      }
    }
    return linked
  }

  // 预置缓存里有、主缓存里没有的文件：在主缓存对应位置建符号链接指过去；之后和普通缓存的文件一样用。
  private async adoptSeed(env: string, name: string, file: ModelFileSpec): Promise<void> {
    const seed = this.seedFile(env, name, file)
    const final = this.cachePath(env, name, file)
    if (!seed || lstatSyncOrNull(final)) return
    try {
      if (statSync(seed).size !== file.size) return
    } catch {
      return
    }
    await mkdir(dirname(final), { recursive: true })
    await symlink(seed, final)
  }

  /**
   * 确保这些模型的文件都在，缺的下载。进度和失败原因写进 onLine。
   * 任一文件所有来源都失败就抛 ModelDownloadError；别的文件会继续下完，不白费。
   */
  async ensure(
    refs: string[],
    options: { onLine?: (line: string) => void; onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
  ): Promise<void> {
    const log = options.onLine ?? (() => undefined)
    const wanted = new Map<string, { env: string; name: string; file: ModelFileSpec }>()
    for (const text of refs) {
      const ref = parseRef(text)
      for (const file of this.filesOf(ref)) wanted.set(`${ref.env}/${ref.name}/${file.path}`, { env: ref.env, name: ref.name, file })
    }
    const missing = [...wanted.entries()].filter(([, item]) => this.locate(item.env, item.name, item.file) === null)
    if (!missing.length) return
    const total = missing.reduce((sum, [, item]) => sum + item.file.size, 0)
    log(`要下载 ${missing.length} 个模型文件，共 ${mb(total)}`)

    // 整批的进度按字节算：各文件已经下到多少加起来除以总数，界面上的百分比和剩余时间才有意义。
    const downloaded = new Map<string, number>()
    let reported = -1
    const report = () => {
      if (!options.onProgress) return
      const sum = [...downloaded.values()].reduce((all, value) => all + value, 0)
      const percent = Math.floor((total ? Math.min(1, sum / total) : 1) * 100)
      if (percent === reported) return
      reported = percent
      options.onProgress(percent / 100)
    }
    const failures: string[] = []
    const waits = missing.map(([key, item]) => {
      let flight = this.inflight.get(key)
      if (flight) {
        log(`${key} 已经有别的任务在下，等它下完`)
      } else {
        const listeners = new Set<(line: string) => void>()
        const byteListeners = new Set<(done: number) => void>()
        const promise = this.download(
          item.env,
          item.name,
          item.file,
          key,
          (line) => listeners.forEach((fn) => fn(line)),
          (bytes) => byteListeners.forEach((fn) => fn(bytes)),
        ).finally(() => {
          byteListeners.clear()
          this.inflight.delete(key)
        })
        flight = { promise, listeners, byteListeners }
        this.inflight.set(key, flight)
      }
      flight.listeners.add(log)
      // 同一文件有几个任务在等时，字节数由正在下的那一份统一报给所有等的人。
      flight.byteListeners.add((bytes) => {
        downloaded.set(key, Math.min(item.file.size, bytes))
        report()
      })
      return flight.promise
        .then(() => {
          downloaded.set(key, item.file.size)
          report()
        })
        .catch((error: unknown) => {
          failures.push(error instanceof Error ? error.message : String(error))
        })
    })
    const done = Promise.all(waits)
    const aborted = new Promise<never>((_, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('已中止')), { once: true })
    })
    await Promise.race([done, aborted])
    if (failures.length) throw new ModelDownloadError(`模型没能下载：${failures.join('；')}`, failures)
    log('模型已就绪')
  }

  // 下一个文件：按来源顺序试，成功就改成正式名。
  private async download(
    env: string,
    name: string,
    file: ModelFileSpec,
    key: string,
    log: (line: string) => void,
    onBytes?: (done: number) => void,
  ): Promise<void> {
    const spec = this.spec(env, name)
    const final = this.cachePath(env, name, file)
    const part = `${final}.part`
    await mkdir(dirname(final), { recursive: true })
    const listed = candidatesFor(spec, file, this.endpoints)
    if (!listed.length) throw new Error(`${key}：没有可用的下载来源`)
    const candidates = await this.orderBySpeed(listed, file, key, log)
    const problems: string[] = []
    const attempts = this.options.attempts ?? 2
    for (const candidate of candidates) {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        log(`下载 ${key}（${mb(file.size)}），来源 ${candidate.label}${attempt > 1 ? `，第 ${attempt} 次` : ''}`)
        try {
          await this.fetchInto(candidate, file, part, key, log, onBytes)
          await this.verify(part, file)
          await rename(part, final)
          log(`${key} 下载完成`)
          return
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          problems.push(`${candidate.label}：${message}`)
          log(`${candidate.label} 失败：${message}`)
          if (error instanceof VerifyError) {
            await rm(part, { force: true })
            break
          }
          if (error instanceof HttpStatusError && error.status >= 400 && error.status < 500 && error.status !== 429) break
          if (attempt < attempts) await sleep(this.options.retryDelayMs ?? 1000)
        }
      }
    }
    throw new Error(`${key}：所有来源都失败（${problems.join('；')}）`)
  }

  // 大文件先测速，按结果重排来源：快的（按用时）在前，超时或出错的居中，不测的（zip 包、不认范围请求）最后。
  // 同一档内保持原顺序；小文件不测，原样返回。测速只取开头几个字节，不写进 part。
  private async orderBySpeed(candidates: Candidate[], file: ModelFileSpec, key: string, log: (line: string) => void): Promise<Candidate[]> {
    if (file.size < (this.options.speedTestMinBytes ?? SPEED_TEST_MIN_BYTES)) return candidates
    const results: SpeedResult[] = await Promise.all(
      candidates.map(async (candidate): Promise<SpeedResult> => (candidate.member ? { kind: 'skip', reason: 'zip 包不测' } : this.speedTest(candidate))),
    )
    const rank = (result: SpeedResult) => (result.kind === 'timed' ? 0 : result.kind === 'slow' ? 1 : 2)
    const seconds = (result: SpeedResult) => (result.kind === 'timed' ? result.seconds : 0)
    const sorted = candidates
      .map((candidate, index) => ({ candidate, result: results[index]! }))
      .sort((a, b) => rank(a.result) - rank(b.result) || seconds(a.result) - seconds(b.result))
    const text = sorted
      .map(({ candidate, result }) => {
        const what =
          result.kind === 'timed' ? `${result.seconds.toFixed(1)} 秒` : result.kind === 'slow' ? result.reason : `不测（${result.reason}）`
        return `${candidate.label} ${what}`
      })
      .join('，')
    const first = sorted[0]!.result.kind === 'timed' ? `先用 ${sorted[0]!.candidate.label}` : '没有测出快的，按原顺序'
    log(`测速 ${key}：${text} → ${first}`)
    return sorted.map((item) => item.candidate)
  }

  // 测一处来源：取开头一段计时。不认范围请求（回 200）的记成不测；超时或出错记成慢的。
  private async speedTest(candidate: Candidate): Promise<SpeedResult> {
    const bytes = this.options.speedTestBytes ?? SPEED_TEST_BYTES
    const timeout = this.options.speedTestTimeoutMs ?? SPEED_TEST_TIMEOUT_MS
    const controller = new AbortController()
    const started = performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<SpeedResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve({ kind: 'slow', reason: '超时' })
      }, timeout)
    })
    const measure = (async (): Promise<SpeedResult> => {
      const response = await this.fetchFn(candidate.url, { headers: { range: `bytes=0-${bytes - 1}` }, signal: controller.signal, redirect: 'follow' })
      if (response.status === 200) {
        await response.body?.cancel().catch(() => undefined)
        return { kind: 'skip', reason: '不支持断点续传' }
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new HttpStatusError(response.status)
      }
      if (!response.body) throw new Error('服务器没有返回内容')
      const reader = response.body.getReader()
      let got = 0
      while (got < bytes) {
        const { done, value } = await reader.read()
        if (done) break
        got += value.length
      }
      await reader.cancel().catch(() => undefined)
      return { kind: 'timed', seconds: (performance.now() - started) / 1000 }
    })().catch((error: unknown): SpeedResult => ({ kind: 'slow', reason: `出错（${error instanceof Error ? error.message : String(error)}）` }))
    try {
      return await Promise.race([measure, limit])
    } finally {
      clearTimeout(timer)
    }
  }

  private async verify(part: string, file: ModelFileSpec): Promise<void> {
    const size = statSync(part).size
    if (size !== file.size) throw new VerifyError(`大小不对，应是 ${file.size}，下到 ${size}`)
    if ((await sha256Of(part)) !== file.sha256) throw new VerifyError('校验值不对')
  }

  // 把来源的内容写进 part：直接下载的接着已有的字节续传，zip 包里的文件整个重来。
  private async fetchInto(
    candidate: Candidate,
    file: ModelFileSpec,
    part: string,
    key: string,
    log: (line: string) => void,
    onBytes?: (done: number) => void,
  ): Promise<void> {
    const signal = this.closed.signal
    let lastLog = 0
    const interval = this.options.logIntervalMs ?? 2000
    const progress = (done: number) => {
      // 总进度每一块都更新，日志按间隔写，免得刷屏。
      onBytes?.(done)
      const now = Date.now()
      if (now - lastLog < interval) return
      lastLog = now
      log(`${key} ${Math.min(100, Math.floor((done / file.size) * 100))}%（${mb(done)} / ${mb(file.size)}）`)
    }
    if (candidate.member) {
      await this.fetchMember(candidate.url, candidate.member, file, part, progress, signal)
      return
    }
    let have = existsSync(part) ? statSync(part).size : 0
    if (have > file.size) {
      await rm(part, { force: true })
      have = 0
    }
    if (have === file.size) {
      onBytes?.(have)
      return
    }
    if (have > 0) {
      log(`${key} 从已有的 ${mb(have)} 接着下`)
      onBytes?.(have)
    }
    const response = await this.fetchFn(candidate.url, { headers: have ? { range: `bytes=${have}-` } : {}, signal, redirect: 'follow' })
    // ModelScope 的小文件按范围取时状态码还是 200，只在 Content-Range 里说明是哪一段：以 Content-Range 为准。
    const served = /bytes (\d+)-/.exec(response.headers.get('content-range') ?? '')?.[1]
    if (response.ok && served !== undefined) {
      if (Number(served) !== have) throw new Error('服务器返回的续传位置不对')
    } else if (response.status === 200) {
      // 服务器不认 Range：丢掉已有的重新写。
      if (have > 0) log(`${candidate.label} 不认断点续传，这个文件从头下`)
      have = 0
    } else {
      await response.body?.cancel().catch(() => undefined)
      throw new HttpStatusError(response.status)
    }
    if (!response.body) throw new Error('服务器没有返回内容')
    let done = have
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        done += chunk.length
        progress(done)
        callback(null, chunk)
      },
    })
    const sink = createWriteStream(part, { flags: have ? 'a' : 'w' })
    await pipeline(Readable.fromWeb(response.body as never), counter, sink, { signal })
  }

  // 取一段范围，返回内容和整个文件的大小。
  private async range(url: string, header: string, signal?: AbortSignal): Promise<{ data: Buffer; total: number }> {
    const response = await this.fetchFn(url, { headers: { range: header }, signal, redirect: 'follow' })
    if (!response.ok || !response.headers.get('content-range')) {
      await response.body?.cancel().catch(() => undefined)
      throw new HttpStatusError(response.status)
    }
    const total = Number(/\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1])
    return { data: Buffer.from(await response.arrayBuffer()), total }
  }

  // 读 zip 包尾的目录，找到包里这个文件的位置和大小。
  private async findMember(url: string, member: string, signal?: AbortSignal) {
    const tail = await this.range(url, 'bytes=-70000', signal)
    const start = tail.total - tail.data.length
    const eocd = tail.data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (eocd < 0) throw new Error('不是 zip 包')
    const cdSize = tail.data.readUInt32LE(eocd + 12)
    const cdOffset = tail.data.readUInt32LE(eocd + 16)
    if (cdOffset === 0xffffffff) throw new Error('不支持 zip64 的包')
    const directory =
      cdOffset >= start ? tail.data.subarray(cdOffset - start, cdOffset - start + cdSize) : (await this.range(url, `bytes=${cdOffset}-${cdOffset + cdSize - 1}`, signal)).data
    for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50; ) {
      const nameLength = directory.readUInt16LE(at + 28)
      const extraLength = directory.readUInt16LE(at + 30)
      const commentLength = directory.readUInt16LE(at + 32)
      if (directory.toString('utf8', at + 46, at + 46 + nameLength) === member) {
        return {
          method: directory.readUInt16LE(at + 10),
          compressed: directory.readUInt32LE(at + 20),
          size: directory.readUInt32LE(at + 24),
          offset: directory.readUInt32LE(at + 42),
        }
      }
      at += 46 + nameLength + extraLength + commentLength
    }
    throw new HttpStatusError(404)
  }

  /** 查一个来源上这个文件有多大（只取几个字节，不下载）；检查来源是否还有效用。 */
  async probe(candidate: Candidate): Promise<number> {
    if (candidate.member) return (await this.findMember(candidate.url, candidate.member)).size
    const response = await this.fetchFn(candidate.url, { headers: { range: 'bytes=0-0' }, redirect: 'follow' })
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) throw new HttpStatusError(response.status)
    const total = /\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]
    return total ? Number(total) : Number(response.headers.get('content-length'))
  }

  // 只读出 zip 包里的一个文件：先在包尾的目录里找到它，再按范围取压缩的字节，边收边解压。
  private async fetchMember(url: string, member: string, file: ModelFileSpec, part: string, progress: (done: number) => void, signal: AbortSignal): Promise<void> {
    const found = await this.findMember(url, member, signal)
    if (found.size !== file.size) throw new VerifyError(`包里的文件大小不对，应是 ${file.size}，包里是 ${found.size}`)
    if (found.method !== 0 && found.method !== 8) throw new Error(`不支持的压缩方式 ${found.method}`)
    const local = (await this.range(url, `bytes=${found.offset}-${found.offset + 29}`, signal)).data
    const dataStart = found.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    const response = await this.fetchFn(url, { headers: { range: `bytes=${dataStart}-${dataStart + found.compressed - 1}` }, signal, redirect: 'follow' })
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined)
      throw new HttpStatusError(response.status)
    }
    let done = 0
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        done += chunk.length
        progress(done)
        callback(null, chunk)
      },
    })
    // 包里的文件解压着写，接不上断点，只能整个重来；先写到自己的临时文件，取完整了才顶替 part。
    // 直接写 part 的话，前一个来源下了一半的字节会被清掉，包这边再断，重试时只能从 0 开始。
    const temp = `${part}.member`
    const stages = found.method === 8 ? [createInflateRaw(), counter] : [counter]
    try {
      await pipeline(Readable.fromWeb(response.body as never), ...(stages as [Transform, Transform]), createWriteStream(temp), { signal })
      await rename(temp, part)
    } finally {
      await rm(temp, { force: true })
    }
  }

  // ---- 离线包 ----

  /** 把缓存里已下好的模型（清单里的文件）打成一个 tar 包，返回放进去的文件数。 */
  async exportPack(output: string): Promise<number> {
    const list: string[] = []
    for (const [env, environment] of Object.entries(this.options.environments)) {
      for (const [name, spec] of Object.entries(environment.models ?? {})) {
        for (const file of spec.files) {
          const path = this.cachePath(env, name, file)
          try {
            if (statSync(path).size === file.size) list.push(join(env, name, file.path))
          } catch {
            // 没下的不放。
          }
        }
      }
    }
    if (!list.length) throw new Error('缓存里还没有下好的模型，没有东西可打包')
    await mkdir(dirname(output), { recursive: true })
    // --dereference：预置缓存来的文件是符号链接，要把真内容打进包，不能只存链接。
    await runTar(['-cf', output, '--dereference', '-C', join(this.options.cacheDir, 'models'), '--null', '-T', '-'], `${list.join('\0')}\0`)
    return list.length
  }

  /**
   * 把离线包里的模型导进缓存。只认清单里的文件，每个都按大小和校验值核对，不对的不要；
   * 已经在的跳过。返回导入的、跳过的（已有）和拒绝的（核对不过）文件。
   */
  async importPack(input: string): Promise<{ imported: string[]; skipped: string[]; rejected: string[] }> {
    const temp = join(this.options.cacheDir, `.import-${process.pid}-${Date.now()}`)
    await mkdir(temp, { recursive: true })
    const result = { imported: [] as string[], skipped: [] as string[], rejected: [] as string[] }
    try {
      await runTar(['-xf', input, '-C', temp, '--no-same-owner', '--no-same-permissions'])
      for (const [env, environment] of Object.entries(this.options.environments)) {
        for (const [name, spec] of Object.entries(environment.models ?? {})) {
          for (const file of spec.files) {
            const label = `${env}/${name}/${file.path}`
            const source = join(temp, env, name, file.path)
            const info = lstatSyncOrNull(source)
            if (!info) continue
            const final = this.cachePath(env, name, file)
            if (existsSync(final) && statSync(final).size === file.size) {
              result.skipped.push(label)
              continue
            }
            if (!info.isFile() || info.size !== file.size || (await sha256Of(source)) !== file.sha256) {
              result.rejected.push(label)
              continue
            }
            await mkdir(dirname(final), { recursive: true })
            await rename(source, final)
            result.imported.push(label)
          }
        }
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    return result
  }
}

function lstatSyncOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

function runTar(args: string[], stdin?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar 失败（${code}）：${stderr.trim().slice(-500)}`))))
    child.stdin.end(stdin ?? '')
  })
}
