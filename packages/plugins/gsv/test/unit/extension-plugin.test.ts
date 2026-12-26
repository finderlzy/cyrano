// 扩展经 ctx.gsv 登记：登记归调用方的插件，调用方关闭时扩展自动撤销，推理服务随之按原配置重启。
// 计算端用替身，只记下起服务和停服务的请求。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context, Service } from 'cordis'
import type { ComputeServiceRequest } from '@cyrano/shared'
import { plugin } from '../../src/server'
import { fakeResources, writeFakeModel } from '../../src/testing'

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

describe('经 ctx.gsv 登记扩展', () => {
  it('登记归调用方的插件；它关闭后扩展撤销，在跑的推理服务停下，下次按原配置拉起', async () => {
    const { stub, started, stopped } = fakeCompute()
    const root = new Context()
    root.plugin(ComputeStub, stub)
    root.plugin(plugin, { startTimeoutMs: 1000 })
    await tick()

    const caller = root.plugin({
      name: 'optimizer',
      inject: ['gsv'],
      apply(ctx: Context) {
        ctx.gsv.registerExtension({
          name: 'optimize',
          files: { 'sitecustomize.py': '# patch' },
          vars: { FLAG: 'on' },
          requestParams: { batch_size: 8 },
        })
      },
    })
    await tick()

    await root.gsv.start(startModel)
    expect(started).toHaveLength(1)
    expect(started[0]!.files).toMatchObject({ 'sitecustomize.py': '# patch' })
    expect(started[0]!.vars).toEqual({ FLAG: 'on' })

    caller.dispose()
    await tick()
    expect(stopped).toEqual(['gsv-tts'])
    expect(root.gsv.status().status).toBe('stopped')

    await root.gsv.start(startModel)
    expect(started).toHaveLength(2)
    expect(Object.keys(started[1]!.files!)).toEqual(['tts_infer.yaml'])
    expect(started[1]!.vars).toBeUndefined()

    await root.fiber.dispose()
  })

  it('规则不符时登记抛错，调用方的插件加载失败，不影响推理服务', async () => {
    const { stub, started } = fakeCompute()
    const root = new Context()
    root.plugin(ComputeStub, stub)
    root.plugin(plugin, {})
    await tick()
    let error: unknown
    root.plugin({
      name: 'bad',
      inject: ['gsv'],
      apply(ctx: Context) {
        try {
          ctx.gsv.registerExtension({ name: 'bad', files: { 'tts_infer.yaml': '' } })
        } catch (e) {
          error = e
        }
      },
    })
    await tick()
    expect(String(error)).toMatch(/占用/)
    await root.gsv.start(startModel)
    expect(Object.keys(started[0]!.files!)).toEqual(['tts_infer.yaml'])
    await root.fiber.dispose()
  })
})
