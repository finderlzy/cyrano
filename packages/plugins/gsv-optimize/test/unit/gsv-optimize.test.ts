// GSV 推理优化插件：登记的内容（文件、变量、请求参数）、关闭后撤销、批大小设置。
// GSV 适配插件配计算端替身，只记下起服务的请求；这里看的是“扩展登记进去之后推理服务拿到什么”。
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context, Service } from 'cordis'
import { computePlaceholders, type ComputeServiceRequest } from '@cyrano/shared'
import { plugin as gsvPlugin } from '@cyrano/plugin-gsv'
import { fakeResources, writeFakeModel } from '@cyrano/plugin-gsv/testing'
import { pluginAsset } from '@cyrano/server-util'
import { manifest } from '../../src/manifest'
import { buildExtension, plugin } from '../../src/server'
import { defaultBatchSize, maxBatchSize, resolveBatchSize } from '../../src/settings'

// 拉起推理服务时直接装的角色模型。
const startModel = writeFakeModel(mkdtempSync(join(tmpdir(), 'cyrano-gsv-start-')), 'start')

function fakeCompute() {
  const started: ComputeServiceRequest[] = []
  const stopped: string[] = []
  let count = 0
  const stub = {
    status: () => ({ gpu: false, services: {}, reachable: true, access: 'none', url: 'x', environments: {} }),
    available: () => true,
    resources: fakeResources(),
    cache: async (file: string) => file,
    refresh: async () => stub.status(),
    waitGpuChecked: async () => stub.status(),
    stopService: async (name: string) => {
      stopped.push(name)
    },
    ensureService: async (request: ComputeServiceRequest) => {
      started.push(request)
      count += 1
      return { id: `id${count}`, url: 'http://127.0.0.1:1', headers: {}, uploadFile: async () => '' }
    },
  }
  return { stub, started, stopped }
}

class ComputeStub extends Service {
  constructor(ctx: Context, stub: unknown) {
    super(ctx, 'compute')
    Object.assign(this, stub)
  }
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

async function setup() {
  const { stub, started, stopped } = fakeCompute()
  const root = new Context()
  root.plugin(ComputeStub, stub)
  root.plugin(gsvPlugin, { startTimeoutMs: 1000 })
  await tick()
  return { root, started, stopped }
}

describe('登记的内容', () => {
  it('推理服务拿到补丁文件、PYTHONPATH 和开关变量，批大小默认 4', async () => {
    const { root, started } = await setup()
    root.plugin(plugin, {})
    await tick()
    await root.gsv.start(startModel)

    const request = started[0]!
    expect(request.files!['sitecustomize.py']).toBe(readFileSync(pluginAsset('gsv-optimize', 'scripts/sitecustomize.py'), 'utf8'))
    expect(request.vars).toMatchObject({
      CYRANO_GSV_OPTIMIZE: '1',
    })
    expect(request.vars).not.toHaveProperty('CYRANO_GSV_OPTIMIZE_BATCH_SIZE')
    // 补丁目录排在最前，后面接 GSV 环境自带的路径。
    expect(request.vars!.PYTHONPATH!.split(':')[0]).toBe(computePlaceholders.service)
    expect(request.vars!.PYTHONPATH!.split(':').length).toBeGreaterThan(1)
    await root.fiber.dispose()
  })

  it('补丁文件本身是 GSV 推理优化的入口脚本', () => {
    const text = readFileSync(pluginAsset('gsv-optimize', 'scripts/sitecustomize.py'), 'utf8')
    expect(text).toContain('CYRANO_GSV_OPTIMIZE')
  })

  it('是挂在 GSV 适配插件扩展口上的小功能插件，没有接口和界面，默认开启', () => {
    expect(manifest).toMatchObject({
      name: 'gsv-optimize',
      layer: 'small',
      dependencies: ['gsv'],
      apiPrefixes: [],
      hasClient: false,
      defaultEnabled: true,
    })
  })
})

describe('关闭后撤销', () => {
  it('插件关闭后推理服务停下，下次按原版配置拉起：没有补丁文件和环境变量', async () => {
    const { root, started, stopped } = await setup()
    const optimize = root.plugin(plugin, {})
    await tick()
    await root.gsv.start(startModel)
    expect(started).toHaveLength(1)

    optimize.dispose()
    await tick()
    expect(stopped).toEqual(['gsv-tts'])

    await root.gsv.start(startModel)
    expect(started).toHaveLength(2)
    expect(Object.keys(started[1]!.files!)).toEqual(['tts_infer.yaml'])
    expect(started[1]!.vars).toBeUndefined()
    await root.fiber.dispose()
  })
})

describe('批大小设置', () => {
  it('写了就用它：只进请求参数，不进环境变量，推理服务不用因此重启', async () => {
    const { root, started } = await setup()
    root.plugin(plugin, { settings: { batchSize: 8 } })
    await tick()
    await root.gsv.start(startModel)
    expect(started[0]!.vars).not.toHaveProperty('CYRANO_GSV_OPTIMIZE_BATCH_SIZE')
    expect(buildExtension(8, '').requestParams).toMatchObject({ batch_size: 8, parallel_infer: true })
    await root.fiber.dispose()
  })

  it('没写取默认的 4', () => {
    expect(defaultBatchSize).toBe(4)
    expect(resolveBatchSize({}, () => {})).toBe(4)
  })

  it('写了 1 到上限的整数就用它', () => {
    expect(resolveBatchSize({ batchSize: 1 }, () => {})).toBe(1)
    expect(resolveBatchSize({ batchSize: maxBatchSize }, () => {})).toBe(maxBatchSize)
  })

  it('写得不对时提醒一声，按默认值', () => {
    for (const bad of [0, -1, 2.5, maxBatchSize + 1, '4', null, Number.NaN]) {
      const warn = (message: string) => warnings.push(message)
      const warnings: string[] = []
      expect(resolveBatchSize({ batchSize: bad }, warn)).toBe(4)
      expect(warnings).toHaveLength(1)
    }
  })
})
