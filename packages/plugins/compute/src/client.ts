// 计算端：经网络把计算交给计算容器。协议见 @cyrano/compute-agent/protocol。
// 只有这里知道计算容器在哪；上层插件拿到的都是“工作目录”“常驻进程”这样的说法，不碰地址。
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { basename, dirname, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import type {
  FileEntry,
  HealthResponse,
  ModelJobStatus,
  RunRequest,
  RunStatus,
  ServiceInfo,
  ServiceRequest,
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
} from '@cyrano/shared'
import { AppError, forwardScriptLine } from '@cyrano/server-util'
import { ProcessError } from '@cyrano/server-util/process'

/** 一次脚本运行里，模型下载最多占整步进度的多少；剩下的留给脚本自己报。 */
const MODEL_DOWNLOAD_SHARE = 0.25

export interface ComputeClientOptions {
  /** 计算容器的地址，例如 http://127.0.0.1:3300。 */
  url: string
  /** 测试用：每发一个请求调用一次。 */
  onRequest?: (method: string, path: string) => void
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

const offline = (url: string, error: string | null): ComputeStatus => ({
  url,
  reachable: false,
  gpu: false,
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
  readonly url: string
  private current: ComputeStatus
  private readonly onRequest?: ComputeClientOptions['onRequest']

  constructor(options: ComputeClientOptions) {
    this.url = options.url.replace(/\/+$/, '')
    this.onRequest = options.onRequest
    this.current = offline(this.url, '还没有连接过计算容器')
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
      const health = reply.body as HealthResponse
      this.current = {
        url: this.url,
        reachable: true,
        gpu: health.gpu,
        concurrency: health.concurrency,
        environments: health.environments,
        services: Object.fromEntries(health.services.map((item) => [item.name, { id: item.id, status: item.status }])),
        error: null,
      }
    } catch (error) {
      this.current = offline(this.url, error instanceof Error ? error.message : String(error))
    }
    return this.current
  }

  async withWorkspace<T>(fn: (workspace: ComputeWorkspace) => Promise<T>): Promise<T> {
    const created = this.expect(await this.call('POST', '/workspaces'), 201)
    const id = created.id as string
    try {
      return await fn(this.workspace(id))
    } finally {
      await this.call('DELETE', `/workspaces/${id}`).catch(() => undefined)
    }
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
    const reply = await this.call('POST', '/services', body, (request.startTimeoutMs ?? 180_000) + 10_000)
    const info = this.expect(reply, 200) as ServiceInfo
    this.current.services[info.name] = { id: info.id, status: info.status }
    const base = `/services/${encodeURIComponent(info.name)}`
    return {
      id: info.id,
      url: `${this.url}${base}/http`,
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

  async stopService(name: string): Promise<void> {
    const reply = await this.call('DELETE', `/services/${encodeURIComponent(name)}`)
    if (reply.status !== 204 && reply.status !== 404) this.expect(reply, 204)
    const known = this.current.services[name]
    if (known) known.status = 'stopped'
  }

  // ---- 工作目录 ----

  private workspace(id: string): ComputeWorkspace {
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
        await put(path, createReadStream(file), await fileDigest(file), statSync(file).size, options.template)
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
      run: (options) => this.run(base, options),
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

  private async run(base: string, options: ComputeRunOptions): Promise<ComputeRunResult> {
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
    const runPath = `${base}/runs/${started.id as string}`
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

  private open(method: string, path: string, headers: Record<string, string>, timeoutMs: number) {
    this.onRequest?.(method, path.split('?')[0]!)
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
