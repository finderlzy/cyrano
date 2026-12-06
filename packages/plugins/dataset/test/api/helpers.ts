// 数据集接口测试的公共部分：起计算容器和宿主（环境就绪、GSV 和各清洗步骤的脚本都是替身、ffmpeg 是替身、内置插件全开）、
// 发请求、上传素材、跑完清洗、等任务结束。
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuiltinPlugins, createHost, type Host, type PluginDefinition } from '@cyrano/host'
import { createNotReadyCheck, createReadyCheck } from '@cyrano/plugin-environment/testing'
import {
  installFakeGsv,
  startFakeCompute,
  updateFakeGsvBehaviour,
  waitNoProcessesUnder,
  type FakeGsvBehaviour,
} from '@cyrano/plugin-gsv/testing'
import { installFake as installAsrFake } from '@cyrano/plugin-asr/testing'
import { installFake as installDereverbFake } from '@cyrano/plugin-dereverb/testing'
import { installFake as installSeparateFake } from '@cyrano/plugin-separate/testing'
import { installFake as installSliceFake } from '@cyrano/plugin-slice/testing'
import type { Dataset, Material, Task } from '@cyrano/shared'
import { makeTone } from '../../src/testing'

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
  upload(path: string, fields: Record<string, string | Buffer | Buffer[]>, filename?: string, method?: string): Promise<Reply>
  /** 新建角色（数据集随之建好）。 */
  character(name?: string, language?: 'zh' | 'ja'): Promise<{ id: number; language: string }>
  /** 角色唯一的一份数据集。 */
  dataset(characterId: number): Promise<Dataset>
  /** 新增一份素材（一次请求一份文件），要求 201，返回它。 */
  material(datasetId: number, data?: Buffer, filename?: string): Promise<Material>
  /** 发起清洗，要求 202，返回数据集。 */
  preprocess(datasetId: number, body?: Record<string, unknown>): Promise<Dataset>
  task(id: number): Promise<Task>
  waitTask(id: number, check?: (task: Task) => boolean, ms?: number): Promise<Task>
  /** 新建角色、上传一份素材、清洗完，切片都还没校对。 */
  reviewing(options?: { language?: 'zh' | 'ja'; material?: Buffer }): Promise<{ character: { id: number }; dataset: Dataset }>
  /** 在 reviewing 的基础上确认校对完成，切片都已校对。 */
  ready(options?: { language?: 'zh' | 'ja'; material?: Buffer }): Promise<{ character: { id: number }; dataset: Dataset }>
  fake(patch: Partial<FakeGsvBehaviour>): void
  setPlugin(name: string, enabled: boolean): Promise<Reply>
  restart(): Promise<void>
  close(): Promise<void>
}

export interface HarnessOptions {
  environmentNotReady?: boolean
  /** 额外装上的插件，例如测试用的清洗步骤。 */
  extra?: PluginDefinition[]
}

/** 一份 12 秒的素材，替身每 4 秒切一段，切出 3 段。 */
export const defaultMaterial = () => makeTone({ seconds: 12, amplitude: 0.5 })

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'cyrano-dataset-api-'))
  installFakeGsv(root, { sliceSeconds: 4 })
  for (const install of [installSeparateFake, installDereverbFake, installSliceFake, installAsrFake]) install(root)
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const check = options.environmentNotReady ? createNotReadyCheck() : createReadyCheck()
  const compute = await startFakeCompute(root)
  const boot = () =>
    createHost({
      rootDir: root,
      dataDir,
      port: 0,
      webDist: null,
      quiet: true,
      definitions: [
        ...createBuiltinPlugins({ environmentCheck: check, ...compute.builtins }),
        ...(options.extra ?? []),
      ],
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
  // 值可以是文本、一份文件，也可以是同名的多份文件（file 重复出现）。
  const upload = (path: string, fields: Record<string, string | Buffer | Buffer[]>, filename = 'material.wav', method = 'POST') => {
    const data = new FormData()
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'string') data.append(key, value)
      else for (const file of Array.isArray(value) ? value : [value]) data.append(key, new Blob([new Uint8Array(file)]), filename)
    }
    return request(path, { method, body: data })
  }
  const expectStatus = (reply: Reply, status: number, what: string) => {
    if (reply.status !== status) throw new Error(`${what}失败：${reply.status} ${JSON.stringify(reply.body)}`)
    return reply.body
  }
  const task = async (id: number) => (await request(`/api/tasks/${id}`)).body as Task
  const waitTask = async (
    id: number,
    check = (current: Task) => !['queued', 'running'].includes(current.status),
    ms = 10000,
  ) => {
    const deadline = Date.now() + ms
    for (;;) {
      const current = await task(id)
      if (check(current)) return current
      if (Date.now() > deadline) throw new Error(`任务 ${id} 没有到达期望的状态：${JSON.stringify(current)}`)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }

  const harness: Harness = {
    root,
    dataDir,
    host,
    request,
    send,
    upload,
    async character(name = '小明', language = 'zh') {
      return expectStatus(await send('POST', '/api/characters', { name, language }), 201, '新建角色')
    },
    async dataset(characterId) {
      return expectStatus(await request(`/api/datasets?characterId=${characterId}`), 200, '读数据集')
    },
    async material(datasetId, data = defaultMaterial(), filename = 'material.wav') {
      const added = expectStatus(await upload(`/api/datasets/${datasetId}/materials`, { file: data }, filename), 201, '上传素材')
      return added[0]
    },
    async preprocess(datasetId, body = {}) {
      return expectStatus(await send('POST', `/api/datasets/${datasetId}/preprocess`, body), 202, '发起清洗')
    },
    task,
    waitTask,
    async reviewing(options = {}) {
      const character = await harness.character('数据集测试', options.language ?? 'zh')
      const dataset = await harness.dataset(character.id)
      await harness.material(dataset.id, options.material)
      const started = await harness.preprocess(dataset.id)
      const done = await waitTask(started.taskId!)
      if (done.status !== 'succeeded') throw new Error(`清洗没有成功：${JSON.stringify(done)}`)
      return { character, dataset: (await request(`/api/datasets/${dataset.id}`)).body }
    },
    async ready(options = {}) {
      const { character, dataset } = await harness.reviewing(options)
      const done = expectStatus(await send('POST', `/api/datasets/${dataset.id}/review/complete`), 200, '确认校对完成')
      return { character, dataset: done }
    },
    fake: (patch) => updateFakeGsvBehaviour(root, patch),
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

/** 写一个文件到测试目录，返回路径。 */
export function writeFixture(h: Harness, name: string, data: Buffer | string): string {
  const file = join(h.root, 'fixtures', name)
  mkdirSync(join(h.root, 'fixtures'), { recursive: true })
  writeFileSync(file, data)
  return file
}
