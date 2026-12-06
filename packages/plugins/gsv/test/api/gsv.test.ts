import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBuiltinPlugins, createHost, type Host, type PluginDefinition } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import {
  installFakeGsv,
  processesUnder,
  readFakeAudio,
  setFakeGsvBehaviour,
  startFakeCompute,
  updateFakeGsvBehaviour,
  waitNoProcessesUnder,
  writeFakeModel,
  type FakeCompute,
} from '@cyrano/plugin-gsv/testing'
import { json, readJsonObject } from '@cyrano/server-util'

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
const hostScript = fileURLToPath(new URL('./host-process.ts', import.meta.url))

// 只在测试里用的小插件：把 GSV 适配的服务接到一个接口上，
// 用来检查 GSV 出错时经宿主返回的状态码和错误形状。
const probe: PluginDefinition = {
  manifest: {
    name: 'gsv-probe',
    title: '探针',
    version: '0.0.0',
    description: '测试用',
    layer: 'feature',
    dependencies: ['gsv'],
    apiPrefixes: ['/api/gsv-probe'],
    hasClient: false,
    defaultEnabled: true,
  },
  plugin: {
    name: 'gsv-probe',
    inject: ['server', 'gsv'],
    apply(ctx: Context) {
      ctx.server.post('/api/gsv-probe/synthesize', async (req, res) => {
        const body = (await readJsonObject(req)) as never
        const result = await ctx.gsv.synthesize(body)
        res.status = 200
        res.headers.set('content-type', result.mediaType)
        res.bytes(result.audio)
      })
      ctx.server.post('/api/gsv-probe/identify', async (req, res) => {
        json(res, 200, await ctx.gsv.identifyWeights((await readJsonObject(req)) as never))
      })
    },
  },
}

let root: string

// 拉起推理服务时直接装的角色模型。
const startModel = () => writeFakeModel(join(root, 'models'), 'start')
let host: Host | null
let compute: FakeCompute

async function startHost(): Promise<Host> {
  host = await createHost({
    rootDir: root,
    dataDir: join(root, 'data'),
    port: 0,
    webDist: null,
    quiet: true,
    definitions: [
      ...createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins }),
      probe,
    ],
  })
  return host
}

// 合成时装着的权重是计算容器模型缓存里的文件，内容与宿主上的一样。
function sameFile(remote: string, local: string): boolean {
  return remote.startsWith(join(root, 'compute', 'cache')) && readFileSync(remote, 'utf8') === readFileSync(local, 'utf8')
}

async function request(path: string, init: RequestInit = {}) {
  const response = await fetch(`${host!.url}${path}`, {
    ...init,
    headers: init.body ? { 'content-type': 'application/json' } : {},
  })
  const type = response.headers.get('content-type') ?? ''
  const body = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body, type }
}

const gsvOf = (h: Host) => h.ctx.get('gsv')!

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-gsv-api-'))
  installFakeGsv(root)
  writeFileSync(join(root, 'ref.wav'), 'RIFFref')
  compute = await startFakeCompute(root)
  host = null
})

afterEach(async () => {
  await host?.close()
  await compute.close()
  try {
    await waitNoProcessesUnder(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe('GSV 适配插件', () => {
  it('作为基础服务插件列出，依赖计算端插件，没有界面', async () => {
    await startHost()
    const plugins = await request('/api/plugins')
    expect(plugins.body.find((item: { name: string }) => item.name === 'gsv')).toMatchObject({
      name: 'gsv',
      layer: 'base',
      enabled: true,
      running: true,
      dependencies: ['compute'],
    })
    const bootstrap = await request('/api/bootstrap')
    expect(bootstrap.body.plugins).not.toContain('gsv')
  })

  it('不按需就不启动 GSV', async () => {
    await startHost()
    expect(processesUnder(root)).toEqual([])
  })
})

describe('环境状态里的 gsv 字段', () => {
  it('反映推理服务的真实状态和已加载的模型', async () => {
    const h = await startHost()
    expect((await request('/api/environment')).body.gsv).toEqual({ status: 'stopped', model: null })

    setFakeGsvBehaviour(root, { startupMs: 800 })
    const starting = gsvOf(h).start(startModel())
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await request('/api/environment')).body.gsv).toEqual({ status: 'starting', model: null })
    await starting
    expect((await request('/api/environment')).body.gsv).toEqual({ status: 'running', model: 'start' })

    const model = writeFakeModel(join(root, 'data', 'models'), '小明 第一版', { loadMs: 1 })
    await gsvOf(h).loadModel(model)
    expect((await request('/api/environment')).body.gsv).toEqual({ status: 'running', model: '小明 第一版' })
    // 重新检测后仍是真实状态。
    expect((await request('/api/environment/check', { method: 'POST' })).body.gsv.status).toBe('running')

    await gsvOf(h).stop()
    expect((await request('/api/environment')).body.gsv).toEqual({ status: 'stopped', model: null })
    await waitNoProcessesUnder(root)
  })

  it('GSV 适配插件关着时为未启动', async () => {
    await startHost()
    await request('/api/plugins/gsv', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    expect((await request('/api/environment')).body.gsv).toEqual({ status: 'stopped', model: null })
  })
})

describe('GSV 出错时经宿主返回 502，原文放进 details', () => {
  it('合成出错', async () => {
    await startHost()
    const model = writeFakeModel(join(root, 'data', 'models'), 'a')
    const response = await request('/api/gsv-probe/synthesize', {
      method: 'POST',
      body: JSON.stringify({
        model,
        text: '会失败[fail]',
        textLang: 'zh',
        refAudioPath: join(root, 'ref.wav'),
        promptText: '参考',
        promptLang: 'zh',
      }),
    })
    expect(response.status).toBe(502)
    expect(response.body).toEqual({
      code: 'gsv_request_failed',
      message: expect.any(String),
      details: expect.objectContaining({ response: { message: 'tts failed', Exception: 'fake failure' } }),
    })
  })

  it('GSV 起不来', async () => {
    await startHost()
    setFakeGsvBehaviour(root, { crashOnStart: true })
    const model = writeFakeModel(join(root, 'data', 'models'), 'a')
    const response = await request('/api/gsv-probe/synthesize', {
      method: 'POST',
      body: JSON.stringify({ model, text: '你好', textLang: 'zh', refAudioPath: join(root, 'ref.wav'), promptText: 'y', promptLang: 'zh' }),
    })
    expect(response.status).toBe(502)
    expect(response.body.code).toBe('gsv_unavailable')
    expect(JSON.stringify(response.body.details)).toContain('CUDA out of memory')
  })

  it('合成成功时拿到音频', async () => {
    await startHost()
    const model = writeFakeModel(join(root, 'data', 'models'), 'a')
    const response = await request('/api/gsv-probe/synthesize', {
      method: 'POST',
      body: JSON.stringify({ model, text: '你好', textLang: 'zh', refAudioPath: join(root, 'ref.wav'), promptText: 'y', promptLang: 'zh' }),
    })
    expect(response.status).toBe(200)
    expect(response.type).toBe('audio/wav')
    expect(sameFile(readFakeAudio(response.body).sovits, model.sovitsPath)).toBe(true)
  })

  it('权重不配套返回 422', async () => {
    await startHost()
    const model = writeFakeModel(join(root, 'data', 'models'), 'a', { gptFamily: 'v1' })
    const response = await request('/api/gsv-probe/identify', { method: 'POST', body: JSON.stringify(model) })
    expect(response.status).toBe(422)
    expect(response.body.code).toBe('weights_version_mismatch')
  })
})

describe('不留残余进程', () => {
  it('插件被关掉时，正在运行的 GSV 整组退出；再打开还能拉起', async () => {
    const h = await startHost()
    await gsvOf(h).start(startModel())
    expect(processesUnder(root).length).toBeGreaterThan(0)
    const response = await request('/api/plugins/gsv', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    expect(response.body).toMatchObject({ name: 'gsv', enabled: false, running: false })
    await waitNoProcessesUnder(root)

    await request('/api/plugins/gsv', { method: 'PATCH', body: JSON.stringify({ enabled: true }) })
    await gsvOf(h).start(startModel())
    expect((await request('/api/environment')).body.gsv.status).toBe('running')
  })

  it('关掉计算端插件会连带关掉 GSV 适配，GSV 整组退出', async () => {
    const h = await startHost()
    await gsvOf(h).start(startModel())
    await request('/api/plugins/compute', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    expect(h.ctx.get('gsv')).toBeUndefined()
    await waitNoProcessesUnder(root)
  })

  it('插件关闭时正在跑的训练也被结束', async () => {
    const h = await startHost()
    const expDir = join(root, 'data', 'exp')
    writeFileSync(join(root, 'a.wav'), 'RIFFa')
    await gsvOf(h).extractFeatures({ version: 'v2Pro', expDir, entries: [{ audio: join(root, 'a.wav'), text: '一', language: 'zh' }] })
    updateFakeGsvBehaviour(root, { epochMs: 500 })
    let started = false
    const running = gsvOf(h)
      .trainSovits({ version: 'v2Pro', expDir, name: 't', epochs: 40, batchSize: 1, onLine: (line: string) => (started ||= line.includes('Epoch')) })
      .catch((error: unknown) => error)
    while (!started) await new Promise((resolve) => setTimeout(resolve, 20))
    await request('/api/plugins/gsv', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    await running
    await waitNoProcessesUnder(root)
  })

  it('宿主正常关闭时 GSV 整组退出', async () => {
    const h = await startHost()
    await gsvOf(h).start(startModel())
    await h.close()
    host = null
    await waitNoProcessesUnder(root)
  })
})

describe('宿主作为独立进程退出：推理服务在计算容器里，不随宿主进程走', () => {
  let child: ChildProcess | null = null

  afterEach(() => {
    child?.kill('SIGKILL')
    child = null
  })

  async function launch(): Promise<void> {
    child = spawn(process.execPath, ['--import', 'tsx', hostScript, root, compute.url], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    await new Promise<void>((resolve, reject) => {
      let output = ''
      child!.stdout!.on('data', (chunk: Buffer) => {
        output += chunk.toString()
        if (output.includes('GSV_RUNNING')) resolve()
      })
      child!.once('exit', (code) => reject(new Error(`宿主进程提前退出：${code}`)))
    })
    // 推理服务确实在跑。
    expect(processesUnder(root).some((item) => item.cmdline.includes('api_v2.py'))).toBe(true)
  }

  it('收到退出信号正常退出时，停掉计算容器里的推理服务', async () => {
    await launch()
    const exited = new Promise<number | null>((resolve) => child!.once('exit', (code) => resolve(code)))
    child!.kill('SIGTERM')
    expect(await exited).toBe(0)
    await waitNoProcessesUnder(root)
  }, 30000)

  it('被强制结束时，推理服务空闲到时由计算容器停下；下次启动能正常拉起', async () => {
    await launch()
    child!.kill('SIGKILL')
    // 宿主进程里设的空闲时长是一秒。
    await waitNoProcessesUnder(root, 10_000)

    await launch()
    child!.kill('SIGKILL')
    await waitNoProcessesUnder(root, 10_000)
  }, 30000)
})
