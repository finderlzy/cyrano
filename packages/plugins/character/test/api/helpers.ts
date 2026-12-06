// 角色和 GSV 模型接口测试的公共部分：起宿主、发请求、造上传表单，以及一个只在测试里用的“别的插件”。
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { createBuiltinPlugins, createHost, type Host, type PluginDefinition } from '@cyrano/host'
import { createNotReadyCheck, createReadyCheck } from '@cyrano/plugin-environment/testing'
import {
  installFakeGsv,
  startFakeCompute,
  waitNoProcessesUnder,
  writeFakeModel,
  type FakeModelOptions,
} from '@cyrano/plugin-gsv/testing'
import { AppError, json, readJsonObject } from '@cyrano/server-util'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'

export interface Reply {
  status: number
  body: any
  type: string
}

// 假装是数据集、推理、任务队列的小插件：
// 登记切片来源和连带删除的参与者，并把角色和 GSV 模型的服务经几个接口露出来，测试才碰得到。
export interface ProbeState {
  /** 这些东西删除时检查不通过，写法 "character:1"、"reference:2"。 */
  blocked: Set<string>
  /** 暂存时就失败。 */
  failStage: boolean
  /** 参与者按角色记的“私有数据”：暂存时删掉，撤回时还原。 */
  records: Map<number, string[]>
  events: string[]
  slices: Map<number, { file: string; text: string; language?: 'zh' | 'ja' }>
}

export function createProbe(state: ProbeState): PluginDefinition {
  return {
    manifest: {
      name: 'character-probe',
      title: '探针',
      version: '0.0.0',
      description: '测试用',
      layer: 'feature',
      dependencies: ['character', 'gsv-model'],
      apiPrefixes: ['/api/character-probe'],
      hasClient: false,
      defaultEnabled: true,
    },
    plugin: {
      name: 'character-probe',
      inject: ['server', 'character', 'gsvModel'],
      apply(ctx: Context) {
        ctx.character.registerDeletion({
          name: 'probe',
          check(target) {
            state.events.push(`check:${target.kind}:${target.id}`)
            if (state.blocked.has(`${target.kind}:${target.id}`)) {
              throw AppError.conflict('正被任务使用', 'resource_in_use', { target })
            }
          },
          async stage(characterId) {
            state.events.push(`stage:${characterId}`)
            if (state.failStage) throw new Error('探针暂存失败')
            const saved = state.records.get(characterId)
            state.records.delete(characterId)
            return {
              commit: () => void state.events.push(`commit:${characterId}`),
              rollback: () => {
                state.events.push(`rollback:${characterId}`)
                if (saved) state.records.set(characterId, saved)
              },
            }
          },
        })
        ctx.gsvModel.registerSliceSource({
          async resolve(sliceId, characterId) {
            if (sliceId === 999) throw AppError.conflict('数据集还没校对', 'dataset_not_reviewed')
            if (characterId < 0) return null
            return state.slices.get(sliceId) ?? null
          },
        })

        ctx.server.post('/api/character-probe/last', async (req, res) => {
          const body = await readJsonObject(req)
          ctx.gsvModel.setLastUsed(body.characterId as number, {
            modelId: body.modelId as number | undefined,
            referenceId: body.referenceId as number | undefined,
          })
          json(res, 200, {})
        })
        ctx.server.post('/api/character-probe/trained', async (req, res) => {
          const body = await readJsonObject(req)
          json(res, 201, await ctx.gsvModel.registerTrainedModel(body.characterId as number, body as never))
        })
        ctx.server.post('/api/character-probe/add-reference', async (req, res) => {
          const body = await readJsonObject(req)
          json(res, 201, await ctx.gsvModel.addReference(body.characterId as number, body as never))
        })
        ctx.server.get('/api/character-probe/model/:id', async (req, res) => {
          json(res, 200, ctx.gsvModel.getModel(Number((req.params as { id: string }).id)) ?? null)
        })
        ctx.server.get('/api/character-probe/reference/:id', async (req, res) => {
          json(res, 200, ctx.gsvModel.getReference(Number((req.params as { id: string }).id)) ?? null)
        })
        ctx.server.get('/api/character-probe/characters', async (_req, res) => {
          json(res, 200, ctx.character.listCharacters())
        })
      },
    },
  }
}

export interface Harness {
  root: string
  dataDir: string
  host: Host
  probe: ProbeState
  request(path: string, init?: RequestInit): Promise<Reply>
  /** 发 JSON。 */
  send(method: string, path: string, body?: unknown): Promise<Reply>
  /** 发表单；值为 Buffer 的当作文件。 */
  form(method: string, path: string, fields: Record<string, string | Buffer | undefined>): Promise<Reply>
  close(): Promise<void>
}

export interface HarnessOptions {
  /** 环境没装好。 */
  environmentNotReady?: boolean
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'cyrano-character-api-'))
  installFakeGsv(root)
  const compute = await startFakeCompute(root)
  const dataDir = join(root, 'data')
  const probe: ProbeState = {
    blocked: new Set(),
    failStage: false,
    records: new Map(),
    events: [],
    slices: new Map(),
  }
  const check = options.environmentNotReady ? createNotReadyCheck() : createReadyCheck()
  const host = await createHost({
    rootDir: root,
    dataDir,
    port: 0,
    webDist: null,
    quiet: true,
    // 探针顶替数据集插件提供切片，所以去掉真的数据集插件和依赖它的插件，免得有两个切片来源。
    // 识别生成台词依赖语音识别，语音识别去掉了它也得去掉。
    definitions: [
      ...createBuiltinPlugins({ environmentCheck: check, ...compute.builtins }).filter(
        (item) => !['dataset', 'separate', 'dereverb', 'slice', 'asr', 'dubbing-asr', 'training', 'rvc-training'].includes(item.manifest.name),
      ),
      createProbe(probe),
    ],
  })

  const request = async (path: string, init: RequestInit = {}): Promise<Reply> => {
    const response = await fetch(`${host.url}${path}`, init)
    const type = response.headers.get('content-type') ?? ''
    const raw = Buffer.from(await response.arrayBuffer())
    let body: unknown = raw
    if (type.includes('json')) body = JSON.parse(raw.toString())
    else if (!raw.length) body = null
    return { status: response.status, body, type }
  }

  return {
    root,
    dataDir,
    host,
    probe,
    request,
    send: (method, path, body) =>
      request(path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    form(method, path, fields) {
      const data = new FormData()
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue
        if (typeof value === 'string') data.append(key, value)
        else data.append(key, new Blob([new Uint8Array(value)]), `${key}.bin`)
      }
      return request(path, { method, body: data })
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
}

/** 一对假权重文件的内容，用来上传。 */
export function fakeWeights(
  harness: Harness,
  name: string,
  options: FakeModelOptions = {},
): { gpt: Buffer; sovits: Buffer } {
  const model = writeFakeModel(join(harness.root, 'fixtures'), name, options)
  return { gpt: readFileSync(model.gptPath), sovits: readFileSync(model.sovitsPath) }
}

export { makeWav }
