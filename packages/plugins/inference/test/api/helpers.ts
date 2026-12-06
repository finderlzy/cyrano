// 推理接口测试的公共部分：起宿主（环境就绪、GSV 是替身、内置插件全开）、发请求、
// 经角色接口备好角色、参考音频和模型，等任务结束。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { createNotReadyCheck, createReadyCheck } from '@cyrano/plugin-environment/testing'
import {
  installFakeGsv,
  startFakeCompute,
  readFakeAudio,
  waitNoProcessesUnder,
  writeFakeModel,
  type FakeModelOptions,
} from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'
import type { Inference, Task } from '@cyrano/shared'

export interface Reply {
  status: number
  body: any
  type: string
}

export interface Harness {
  root: string
  dataDir: string
  host: Host
  request(path: string, init?: RequestInit): Promise<Reply>
  send(method: string, path: string, body?: unknown): Promise<Reply>
  character(name?: string, language?: 'zh' | 'ja'): Promise<{ id: number }>
  reference(characterId: number, text?: string, language?: 'zh' | 'ja'): Promise<{ id: number }>
  model(characterId: number, name: string, options?: FakeModelOptions): Promise<{ id: number; version: string }>
  /** 发起推理，要求 202，返回推理记录。 */
  infer(body: Record<string, unknown>): Promise<Inference>
  task(id: number): Promise<Task>
  waitTask(id: number, check?: (task: Task) => boolean, ms?: number): Promise<Task>
  /** 取合成出的音频，并解出替身写在里面的内容：当时装着哪对权重、发给 GSV 的请求。 */
  audio(inferenceId: number): Promise<ReturnType<typeof readFakeAudio>>
  setPlugin(name: string, enabled: boolean): Promise<Reply>
  restart(): Promise<void>
  close(): Promise<void>
}

export interface HarnessOptions {
  environmentNotReady?: boolean
  /** 首次启动前写进插件配置文件的推理插件设置。 */
  inferenceSettings?: Record<string, unknown>
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'cyrano-inference-api-'))
  installFakeGsv(root)
  const compute = await startFakeCompute(root)
  const dataDir = join(root, 'data')
  if (options.inferenceSettings) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      join(dataDir, 'plugins.json'),
      JSON.stringify({ version: 1, plugins: { inference: { enabled: true, settings: options.inferenceSettings } } }),
    )
  }
  const check = options.environmentNotReady ? createNotReadyCheck() : createReadyCheck()
  const boot = () =>
    createHost({
      rootDir: root,
      dataDir,
      port: 0,
      webDist: null,
      quiet: true,
      definitions: createBuiltinPlugins({ environmentCheck: check, ...compute.builtins }),
    })
  let host = await boot()

  const request = async (path: string, init: RequestInit = {}): Promise<Reply> => {
    const response = await fetch(`${host.url}${path}`, init)
    const type = response.headers.get('content-type') ?? ''
    const raw = Buffer.from(await response.arrayBuffer())
    let body: unknown = raw
    if (type.includes('json')) body = JSON.parse(raw.toString())
    else if (!raw.length) body = null
    return { status: response.status, body, type }
  }
  const send = (method: string, path: string, body?: unknown) =>
    request(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const form = (path: string, fields: Record<string, string | Buffer>) => {
    const data = new FormData()
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'string') data.append(key, value)
      else data.append(key, new Blob([new Uint8Array(value)]), `${key}.bin`)
    }
    return request(path, { method: 'POST', body: data })
  }
  const expectStatus = (reply: Reply, status: number, what: string) => {
    if (reply.status !== status) throw new Error(`${what}失败：${reply.status} ${JSON.stringify(reply.body)}`)
    return reply.body
  }
  const task = async (id: number) => (await request(`/api/tasks/${id}`)).body as Task
  let fixtures = 0

  const harness: Harness = {
    root,
    dataDir,
    host,
    request,
    send,
    async character(name = '小明', language = 'zh') {
      return expectStatus(await send('POST', '/api/characters', { name, language }), 201, '新建角色')
    },
    async reference(characterId, text = '参考文本', language) {
      const fields: Record<string, string | Buffer> = { file: makeWav(5), text }
      if (language) fields.language = language
      return expectStatus(await form('/api/gsv/references', { characterId: String(characterId), ...fields }), 201, '登记参考音频')
    },
    async model(characterId, name, modelOptions = {}) {
      const files = writeFakeModel(join(root, 'fixtures', String(fixtures++)), name, modelOptions)
      return expectStatus(
        await form('/api/gsv/models', {
          characterId: String(characterId),
          name,
          gpt: readFileSync(files.gptPath),
          sovits: readFileSync(files.sovitsPath),
        }),
        201,
        '导入模型',
      )
    },
    async infer(body) {
      return expectStatus(await send('POST', '/api/gsv/inferences', body), 202, '发起推理')
    },
    task,
    async waitTask(id, check = (current) => !['queued', 'running'].includes(current.status), ms = 8000) {
      const deadline = Date.now() + ms
      for (;;) {
        const current = await task(id)
        if (check(current)) return current
        if (Date.now() > deadline) throw new Error(`任务 ${id} 没有到达期望的状态：${JSON.stringify(current)}`)
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    },
    async audio(inferenceId) {
      const reply = await request(`/api/gsv/inferences/${inferenceId}/audio`)
      if (reply.status !== 200) throw new Error(`取音频失败：${reply.status} ${JSON.stringify(reply.body)}`)
      return readFakeAudio(reply.body as Buffer)
    },
    setPlugin: (name, enabled) => send('PATCH', `/api/plugins/${name}`, { enabled }),
    async restart() {
      await host.close()
      await waitNoProcessesUnder(root)
      host = await boot()
      harness.host = host
    },
    async close() {
      await host.close()
      await compute.close()
      try {
        await waitNoProcessesUnder(root)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  }
  return harness
}

/** 备好一套能推理的东西：角色、一条参考音频、一个模型。 */
export async function prepare(h: Harness, options: FakeModelOptions = {}) {
  const character = await h.character()
  const reference = await h.reference(character.id, '参考文本')
  const model = await h.model(character.id, 'm', options)
  return { character, reference, model }
}
