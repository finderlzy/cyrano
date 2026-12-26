// GSV 推理服务在资源租约里的登记：计算端连不上一阵、登记过期之后，下次用到推理服务会重新登记；
// 过期期间有训练要独占显卡，对账会直接停掉这个没登记的推理服务，不会两边一起占着显存。
// 计算容器程序是真的，GSV 是替身；租约用假时钟、不起定时器，到期由测试手动推。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ComputeClient } from '@cyrano/plugin-compute/client'
import { LEASE_TTL_MS, ResourceRegistry } from '@cyrano/plugin-compute'
import { GsvManager } from '../../src/manager'
import { installFakeGsv, startFakeCompute, waitNoProcessesUnder, writeFakeModel, type FakeCompute } from '../../src/testing'

let root: string
let compute: FakeCompute
let client: ComputeClient
let registry: ResourceRegistry
let manager: GsvManager
let now: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-gsv-lease-'))
  installFakeGsv(root)
  compute = await startFakeCompute(root, { gpu: true })
  now = 1_000_000
  registry = new ResourceRegistry({
    clock: () => now,
    timers: false,
    probe: {
      services: () => client.probe().services(),
      stopService: (name) => client.stopService(name),
      workspaces: () => client.probe().workspaces(),
      deleteWorkspace: (id, data) => client.probe().deleteWorkspace(id, data),
    },
  })
  client = new ComputeClient({ url: compute.url, resources: registry })
  await client.refresh()
  manager = new GsvManager({ compute: () => client as never, idleMs: 60_000, startTimeoutMs: 5000 })
})

afterEach(async () => {
  await manager.dispose()
  await compute.close()
  await waitNoProcessesUnder(root).finally(() => rm(root, { recursive: true, force: true }))
})

const labels = () => registry.list().map((lease) => lease.holder.label)

// 计算端状态轮询一直没看到推理服务（例如隧道断了），登记过期。
async function expire() {
  now += LEASE_TTL_MS + 1
  await registry.sweep()
}

describe('推理服务的登记过期之后', () => {
  it('下次用到推理服务时重新登记', async () => {
    const model = writeFakeModel(join(root, 'models'), 'start')
    await manager.start(model)
    expect(labels()).toEqual(['GSV 推理服务'])
    await expire()
    expect(labels()).toEqual([])

    await manager.start(model)
    expect(labels()).toEqual(['GSV 推理服务'])
  })

  it('这期间有训练要独占显卡：对账停掉没登记的推理服务，之后再要推理服务会重新拉起', async () => {
    const model = writeFakeModel(join(root, 'models'), 'start')
    await manager.start(model)
    await expire()

    await registry.using({ kind: 'gpu' }, { label: '训练', gpu: 'exclusive', task: null }, async () => {
      const status = await client.refresh()
      expect(status.services['gsv-tts']?.status ?? 'stopped').toBe('stopped')
    })

    await manager.start(model)
    expect(manager.status().status).toBe('running')
    expect(labels()).toEqual(['GSV 推理服务'])
  })
})
