// 环境接口，对着 docs/api.md 第 3 节和 1.2 节写：
// 就绪由计算端报告（计算容器连得上，且里面的 GSV 环境可用）；没就绪时写接口返回 409 environment_not_ready；
// 装环境的接口都已删除，请求它们返回 404。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { ErrorCodes, type ErrorBody } from '@cyrano/shared'
import { installFakeGsv, startFakeCompute, type FakeCompute } from '@cyrano/plugin-gsv/testing'

let root: string
let compute: FakeCompute | null
let host: Host

type Environments = NonNullable<Parameters<typeof startFakeCompute>[1]>['environments']

// 默认问计算端；给了 check 就用它代替，让测试能随时改变“就绪与否”。
async function start(options: { environments?: Environments; check?: () => Promise<ErrorBody | null> } = {}) {
  compute = await startFakeCompute(root, options.environments ? { environments: options.environments } : {})
  host = await createHost({
    rootDir: root,
    dataDir: join(root, 'data'),
    port: 0,
    webDist: null,
    quiet: true,
    definitions: createBuiltinPlugins({ ...compute.builtins, enableDemo: true, environmentCheck: options.check }),
  })
}

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${host.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function waitStatus(expected: string, negate = false) {
  const deadline = Date.now() + 5000
  for (;;) {
    const env = await call('GET', '/api/environment')
    if ((env.body.status === expected) !== negate) return env.body
    if (Date.now() > deadline) throw new Error(`环境没有变成 ${expected}：${JSON.stringify(env.body)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const notReady = (message = '计算容器没有就绪'): ErrorBody => ({ code: ErrorCodes.environmentNotReady, message, details: {} })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-env-'))
  installFakeGsv(root)
  compute = null
})

afterEach(async () => {
  await host?.close()
  await compute?.close()
  await rm(root, { recursive: true, force: true })
})

describe('GET /api/environment', () => {
  it('报告计算容器连接状态和清洗、GSV、RVC 三份环境', async () => {
    await start()
    const env = await call('GET', '/api/environment')
    expect(env.status).toBe(200)
    expect(Object.keys(env.body).sort()).toEqual(['computeUrl', 'environments', 'gpu', 'gsv', 'status', 'steps', 'version'])
    expect(env.body.status).toBe('ready')
    expect(typeof env.body.version).toBe('string')
    expect(env.body.steps).toEqual([expect.objectContaining({ id: 'compute', status: 'done' })])
    expect(env.body.environments).toEqual({
      cleaning: { available: true, reason: null },
      gsv: { available: true, reason: null },
      rvc: { available: true, reason: null },
    })
    expect(env.body.gsv).toEqual({ status: 'stopped', model: null })
    // 计算端地址：设置页显示它，让用户知道连的是哪一个计算容器。
    expect(env.body.computeUrl).toBe(compute!.builtins.compute!.url)
  })

  it('一份环境不可用不影响计算容器和其他环境', async () => {
    await start({ environments: { clean: { python: join(root, 'missing-python'), root: join(root, 'clean') }, gsv: { python: join(root, 'missing-python'), root: join(root, 'gsv') } } })
    const env = await call('GET', '/api/environment')
    expect(env.body.status).toBe('ready')
    expect(env.body.steps[0]).toMatchObject({ id: 'compute', status: 'done' })
    expect(env.body.environments).toMatchObject({
      cleaning: { available: false },
      gsv: { available: false },
      rvc: { available: false },
    })
    expect((await call('POST', '/api/demo/notes', { text: '计算容器仍可用' })).status).toBe(201)
  })

  it('计算容器断开后变成 not_ready，连回来后自动恢复，不用手动刷新', async () => {
    await start()
    await waitStatus('ready')
    const url = new URL(compute!.url)
    await compute!.close()
    const down = await waitStatus('ready', true)
    expect(down.status).toBe('not_ready')
    expect(down.steps[0]).toMatchObject({ status: 'failed', error: { code: 'environment_not_ready' } })
    expect(down.steps[0].error.message).toContain('连不上计算容器')
    compute = await startFakeCompute(root, { port: Number(url.port) })
    await waitStatus('ready')
  })
})

describe('POST /api/environment/check', () => {
  it('重新检测一遍，按实际结果刷新状态，返回新的状态', async () => {
    let error: ErrorBody | null = null
    await start({ check: async () => error })
    expect((await call('GET', '/api/environment')).body.status).toBe('ready')

    error = notReady('测试里让它没就绪')
    const bad = await call('POST', '/api/environment/check')
    expect(bad.status).toBe(200)
    expect(bad.body.status).toBe('not_ready')
    expect(bad.body.steps[0]).toMatchObject({ id: 'compute', status: 'failed', error: { message: '测试里让它没就绪' } })
    // 没有再次检测时，读到的仍是刚才那次的结果。
    expect((await call('GET', '/api/environment')).body.status).toBe('not_ready')

    error = null
    const good = await call('POST', '/api/environment/check')
    expect(good.body).toMatchObject({ status: 'ready', steps: [{ id: 'compute', status: 'done' }] })
  })
})

describe('模型', () => {
  it('GET /api/environment/models：列出各按需下载的模型有没有下好，带“全部下载”的进度', async () => {
    await start()
    const reply = await call('GET', '/api/environment/models')
    expect(reply.status).toBe(200)
    expect(reply.body.download).toEqual({ status: 'idle', progress: 0, lines: [], error: null })
    const refs = reply.body.models.map((model: { ref: string }) => model.ref).sort()
    expect(refs).toEqual(['clean/asr', 'clean/uvr5', 'gsv/g2pw', 'gsv/pretrained', 'rvc/hubert', 'rvc/pretrained_v2', 'rvc/rmvpe'])
    const pretrained = reply.body.models.find((model: { ref: string }) => model.ref === 'gsv/pretrained')
    expect(pretrained.title).toBe('GSV 底模和文本模型')
    expect(pretrained.groups).toContain('sovits-v2Pro')
    expect(pretrained.files[0]).toMatchObject({ present: true })
  })

  it('POST /api/environment/models/download：后台下载全部，下完状态变成 done（已经都在的立刻完成）', async () => {
    await start()
    const started = await call('POST', '/api/environment/models/download')
    expect(started.status).toBe(202)
    const deadline = Date.now() + 5000
    for (;;) {
      const state = (await call('GET', '/api/environment/models')).body.download
      if (state.status === 'done') {
        // 已经都在时立刻完成，进度也该是满的。
        expect(state.progress).toBe(1)
        break
      }
      if (state.status === 'failed' || Date.now() > deadline) throw new Error(`下载没完成：${JSON.stringify(state)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })

  it('全部下载是一个任务（models-download）：进队列、存库，重启后照样查得到最近一次的结果', async () => {
    await start()
    const started = await call('POST', '/api/environment/models/download')
    expect(started.status).toBe(202)
    const taskId = started.body.download.taskId as number
    expect(taskId).toBeGreaterThan(0)
    const deadline = Date.now() + 5000
    for (;;) {
      const task = (await call('GET', `/api/tasks/${taskId}`)).body
      if (task.status === 'succeeded') break
      if (task.status === 'failed' || Date.now() > deadline) throw new Error(`下载任务没完成：${JSON.stringify(task)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const listed = (await call('GET', '/api/tasks?type=models-download')).body
    expect(listed.items.map((task: { id: number }) => task.id)).toEqual([taskId])
    expect(listed.items[0]).toMatchObject({ target: { type: 'environment', id: 1 }, steps: [{ id: 'download', status: 'done' }] })
    const state = (await call('GET', '/api/environment/models')).body.download
    expect(state).toMatchObject({ status: 'done', progress: 1, error: null, taskId })
    // 日志取任务日志，不带时间前缀。
    expect(state.lines.some((line: string) => line.startsWith('['))).toBe(false)

    // 宿主重启：最近一次下载的结果从任务记录里读回来。
    await host.close()
    host = await createHost({
      rootDir: root,
      dataDir: join(root, 'data'),
      port: 0,
      webDist: null,
      quiet: true,
      definitions: createBuiltinPlugins({ ...compute!.builtins, enableDemo: true }),
    })
    expect((await call('GET', '/api/environment/models')).body.download).toMatchObject({ status: 'done', taskId })
  })
})

describe('GET /api/environment/leases', () => {
  it('列出现在谁占着显卡、常驻服务和工作区；没人占着就是空的', async () => {
    await start()
    const { status, body } = await call('GET', '/api/environment/leases')
    expect(status).toBe(200)
    expect(body).toEqual([])
  })
})

describe('装环境的接口已删除', () => {
  it.each([
    ['POST', '/api/environment/install'],
    ['POST', '/api/environment/cancel'],
    ['DELETE', '/api/environment/cache'],
    ['GET', '/api/environment/log'],
  ])('%s %s 返回 404', async (method, path) => {
    await start()
    const reply = await call(method, path)
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('not_found')
  })

  it('下载线路和代理的错误码已删除，没就绪的错误码保留', () => {
    expect(ErrorCodes).not.toHaveProperty('unknownRoute')
    expect(ErrorCodes).not.toHaveProperty('invalidProxy')
    expect(Object.values(ErrorCodes)).not.toContain('unknown_route')
    expect(Object.values(ErrorCodes)).not.toContain('invalid_proxy')
    expect(ErrorCodes.environmentNotReady).toBe('environment_not_ready')
  })
})

describe('环境未就绪（docs/api.md 1.2）', () => {
  it('其余写接口一律 409 environment_not_ready，环境接口、插件接口和只读查询不受限', async () => {
    await start({ check: async () => notReady() })

    const blocked = await call('POST', '/api/demo/notes', { text: 'x' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('environment_not_ready')
    expect(blocked.body.message).toBe('计算容器没有就绪')

    expect((await call('GET', '/api/demo/notes')).status).toBe(200)
    expect((await call('POST', '/api/environment/check')).status).toBe(200)
    expect((await call('GET', '/api/plugins')).status).toBe(200)
    expect((await call('PATCH', '/api/plugins/demo', { enabled: true })).status).toBe(200)
    // 不存在的接口仍是 404，不被门禁遮住。
    expect((await call('POST', '/api/nowhere', {})).status).toBe(404)
  })

  it('就绪后放行；再变成没就绪后重新拦住', async () => {
    let error: ErrorBody | null = notReady()
    await start({ check: async () => error })
    expect((await call('POST', '/api/demo/notes', { text: 'x' })).status).toBe(409)

    error = null
    await call('POST', '/api/environment/check')
    expect((await call('POST', '/api/demo/notes', { text: 'ok' })).status).toBe(201)

    error = notReady()
    await call('POST', '/api/environment/check')
    expect((await call('POST', '/api/demo/notes', { text: 'again' })).body.code).toBe('environment_not_ready')
  })

  it('不给检测函数时由计算端报告：计算容器断开，写接口随之被拦', async () => {
    await start()
    await waitStatus('ready')
    expect((await call('POST', '/api/demo/notes', { text: 'ok' })).status).toBe(201)
    await compute!.close()
    await waitStatus('ready', true)
    expect((await call('POST', '/api/demo/notes', { text: 'x' })).body.code).toBe('environment_not_ready')
  })
})

describe('插件开关', () => {
  it('环境插件关闭后接口返回 409 plugin_disabled，门禁一并撤销', async () => {
    await start({ check: async () => notReady() })
    expect((await call('POST', '/api/demo/notes', { text: 'x' })).status).toBe(409)

    await host.runtime.setEnabled('environment', false)
    const disabled = await call('GET', '/api/environment')
    expect(disabled.status).toBe(409)
    expect(disabled.body).toMatchObject({ code: 'plugin_disabled', details: { plugin: 'environment' } })
    expect((await call('POST', '/api/demo/notes', { text: 'x' })).status).toBe(201)

    await host.runtime.setEnabled('environment', true)
    expect((await call('GET', '/api/environment')).status).toBe(200)
    expect((await call('POST', '/api/demo/notes', { text: 'y' })).body.code).toBe('environment_not_ready')
  })
})
