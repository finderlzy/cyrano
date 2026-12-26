// 资源租约：用假时钟和假的计算端对账接口，测到期、续约、让出、对账、取消不等、409、任务结束兜底。
import { describe, expect, it } from 'vitest'
import { runInTask } from '@cyrano/server-util'
import { ResourceRegistry, type ResourceProbe } from '../../src/resources'

function setup(overrides: Partial<ResourceProbe> = {}, options: { timers?: boolean } = {}) {
  const clock = { now: 1_000_000 }
  const calls = { stopped: [] as string[], deleted: [] as string[], warnings: [] as string[] }
  const probe: ResourceProbe = {
    services: async () => [],
    stopService: async (name) => void calls.stopped.push(name),
    workspaces: async () => [],
    deleteWorkspace: async (id) => void calls.deleted.push(id),
    ...overrides,
  }
  const registry = new ResourceRegistry({
    probe,
    clock: () => clock.now,
    timers: options.timers ?? false,
    warn: (message) => calls.warnings.push(message),
  })
  return { registry, clock, calls }
}

const gpu = { kind: 'gpu' } as const
const tts = { kind: 'service', name: 'gsv-tts' } as const
const tick = () => new Promise((done) => setTimeout(done, 10))

describe('到期和续约', () => {
  it('到期没人续约就算放开，显卡租约到期记一条警告', async () => {
    const { registry, clock, calls } = setup()
    await registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared' })
    clock.now += 59_000
    await registry.sweep()
    expect(registry.list()).toHaveLength(1)
    clock.now += 2_000
    await registry.sweep()
    expect(registry.list()).toEqual([])
    expect(calls.warnings[0]).toContain('RVC 变声')
  })

  it('续约后重新计时', async () => {
    const { registry, clock } = setup()
    const lease = await registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared' })
    clock.now += 50_000
    lease.renew()
    clock.now += 50_000
    await registry.sweep()
    expect(registry.list()).toHaveLength(1)
    clock.now += 11_000
    await registry.sweep()
    expect(registry.list()).toEqual([])
  })

  it('持有者在时自动续约，放开后不再续', async () => {
    // 真时钟：假时钟不走，看不出续约。
    const registry = new ResourceRegistry({ probe: setup().registry['options'].probe, timers: true })
    const lease = await registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared', ttlMs: 60 })
    const first = lease.lease.expiresAt
    await new Promise((done) => setTimeout(done, 120))
    expect(lease.lease.expiresAt > first).toBe(true)
    await registry.sweep()
    expect(registry.list()).toHaveLength(1)
    await lease.release()
    expect(registry.list()).toEqual([])
    registry.dispose()
  })

  it('常驻服务靠状态轮询续约：见到在跑就续，之后没见到超时就去掉，不动计算端', async () => {
    const { registry, clock, calls } = setup()
    await registry.acquire(tts, { label: 'GSV 推理服务', task: null, gpu: 'shared' })
    for (let i = 0; i < 5; i++) {
      clock.now += 30_000
      registry.observeServices(['gsv-tts'])
      await registry.sweep()
    }
    expect(registry.list()).toHaveLength(1)
    clock.now += 61_000
    await registry.sweep()
    expect(registry.list()).toEqual([])
    expect(calls.stopped).toEqual([])
  })

  it('工作区租约放开或到期时，让计算端删掉工作区', async () => {
    const { registry, clock, calls } = setup()
    const a = await registry.acquire({ kind: 'workspace', id: 'w1' }, { label: '工作区', data: { url: 'u' } })
    await registry.acquire({ kind: 'workspace', id: 'w2' }, { label: '工作区' })
    await a.release()
    expect(calls.deleted).toEqual(['w1'])
    clock.now += 61_000
    await registry.sweep()
    expect(calls.deleted).toEqual(['w1', 'w2'])
  })

  it('附带信息可以更新，放开两次没有副作用', async () => {
    const { registry, calls } = setup()
    const lease = await registry.acquire({ kind: 'workspace', id: 'w1' }, { label: '工作区' })
    lease.update({ run: 'r1' })
    expect(registry.list()[0]!.data).toEqual({ run: 'r1' })
    await lease.release()
    await lease.release()
    expect(calls.deleted).toEqual(['w1'])
  })
})

describe('显卡', () => {
  it('独占申请让能让出的占用让出：先 revoke，再登记', async () => {
    const { registry } = setup()
    const reasons: string[] = []
    let service: Awaited<ReturnType<typeof registry.acquire>>
    // 真实的持有者在 revoke 里停掉服务并放开自己的租约。
    const revoke = async (reason: string) => {
      reasons.push(reason)
      await service.release()
    }
    service = await registry.acquire(tts, { label: 'GSV 推理服务', task: null, gpu: 'shared', revoke })
    expect(service.lease.revocable).toBe(true)
    const train = await registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' })
    expect(reasons).toEqual(['RVC 训练要独占显卡'])
    expect(registry.list().map((item) => item.holder.label)).toEqual(['RVC 训练'])
    expect(train.lease.gpu).toBe('exclusive')
  })

  it('revoke 返回了但没放开自己的租约，也算放开', async () => {
    const { registry } = setup()
    await registry.acquire(tts, { label: 'GSV 推理服务', task: null, gpu: 'shared', revoke: async () => undefined })
    await registry.acquire(gpu, { label: 'GSV 训练', gpu: 'exclusive' })
    expect(registry.list().map((item) => item.holder.label)).toEqual(['GSV 训练'])
  })

  it('让不出的占用就等，放开后继续', async () => {
    const { registry } = setup()
    const convert = await registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared' })
    let got = false
    const pending = registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' }).then((lease) => ((got = true), lease))
    await tick()
    expect(got).toBe(false)
    await convert.release()
    expect((await pending).lease.holder.label).toBe('RVC 训练')
  })

  it('等的时候取消任务就不再等', async () => {
    const { registry } = setup()
    await registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared' })
    const controller = new AbortController()
    const pending = registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive', signal: controller.signal })
    await tick()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    expect(registry.list()).toHaveLength(1)
  })

  it('等的时候读当前任务的取消信号，等待原因写进任务日志', async () => {
    const { registry } = setup()
    await registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared' })
    const controller = new AbortController()
    const lines: string[] = []
    const scope = { id: 7, signal: controller.signal, note: () => undefined, notes: () => ({}), log: (line: string) => void lines.push(line) }
    const pending = runInTask(scope, () => registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' }))
    await tick()
    expect(lines.join('\n')).toContain('等显卡空出来：被“RVC 变声”占着')
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('有人独占时，共用显卡和常驻服务的申请直接报 409 gpu_busy，不排队', async () => {
    const { registry } = setup()
    await registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' })
    await expect(registry.acquire(gpu, { label: 'RVC 变声', gpu: 'shared' })).rejects.toMatchObject({
      status: 409,
      code: 'gpu_busy',
    })
    await expect(registry.acquire(tts, { label: 'GSV 推理服务', task: null })).rejects.toMatchObject({ status: 409, code: 'gpu_busy' })
  })

  it('共用的可以同时有多份；独占和独占互相等', async () => {
    const { registry } = setup()
    await registry.acquire(gpu, { label: 'A', gpu: 'shared' })
    await registry.acquire(gpu, { label: 'B', gpu: 'shared' })
    expect(registry.list()).toHaveLength(2)
    const first = setup().registry
    const one = await first.acquire(gpu, { label: '训练一', gpu: 'exclusive' })
    let second = false
    const next = first.acquire(gpu, { label: '训练二', gpu: 'exclusive' }).then(() => (second = true))
    await tick()
    expect(second).toBe(false)
    await one.release()
    await next
  })

  it('申请显卡不说独占还是共用，算调用错误', async () => {
    const { registry } = setup()
    await expect(registry.acquire(gpu, { label: 'x' })).rejects.toThrow('独占还是共用')
  })

  it('using 做完或出错都放开', async () => {
    const { registry } = setup()
    await expect(
      registry.using(gpu, { label: 'RVC 训练', gpu: 'exclusive' }, async () => {
        expect(registry.list()).toHaveLength(1)
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(registry.list()).toEqual([])
  })
})

describe('和计算端对账', () => {
  it('独占申请前，停掉计算端在跑而本机没登记的常驻服务', async () => {
    const { registry, calls } = setup({ services: async () => ['gsv-tts'] })
    await registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' })
    expect(calls.stopped).toEqual(['gsv-tts'])
  })

  it('本机登记了的服务不在对账里停，而是走 revoke', async () => {
    const { registry, calls } = setup({ services: async () => ['gsv-tts'] })
    let revoked = 0
    await registry.acquire(tts, { label: 'GSV 推理服务', task: null, revoke: async () => void (revoked += 1) })
    await registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' })
    expect(calls.stopped).toEqual([])
    expect(revoked).toBe(1)
  })

  it('删掉有进程在跑却没人认领的工作区，有租约的不动', async () => {
    const { registry, calls } = setup({ workspaces: async () => ['old', 'mine'] })
    await registry.acquire({ kind: 'workspace', id: 'mine' }, { label: '工作区' })
    await registry.acquire(gpu, { label: 'GSV 训练', gpu: 'exclusive' })
    expect(calls.deleted).toEqual(['old'])
  })

  it('对账失败不拦申请，只记警告', async () => {
    const { registry, calls } = setup({
      services: async () => {
        throw new Error('连不上')
      },
    })
    await registry.acquire(gpu, { label: 'RVC 训练', gpu: 'exclusive' })
    expect(calls.warnings.some((line) => line.includes('对账'))).toBe(true)
  })
})

describe('任务', () => {
  it('不给任务时取当前任务；明确给 null 表示不属于任何任务', async () => {
    const { registry } = setup()
    const scope = { id: 3, signal: new AbortController().signal, note: () => undefined, notes: () => ({}), log: () => undefined }
    await runInTask(scope, async () => {
      await registry.acquire(gpu, { label: '变声', gpu: 'shared' })
      await registry.acquire(tts, { label: 'GSV 推理服务', task: null })
    })
    expect(registry.list().map((item) => item.holder.task)).toEqual([3, null])
  })

  it('任务结束时兜底放开它名下的全部租约，别人的不动', async () => {
    const { registry, calls } = setup()
    await registry.acquire(gpu, { label: '变声', gpu: 'shared', task: 5 })
    await registry.acquire({ kind: 'workspace', id: 'w' }, { label: '工作区', task: 5 })
    await registry.acquire(tts, { label: 'GSV 推理服务', task: null })
    await registry.releaseHeldBy(5)
    expect(registry.list().map((item) => item.holder.label)).toEqual(['GSV 推理服务'])
    expect(calls.deleted).toEqual(['w'])
  })

  it('常驻服务同名只有一个：同一持有者重复申请返回原来那份，别的持有者被拒', async () => {
    const { registry } = setup()
    const first = await registry.acquire(tts, { label: 'GSV 推理服务', task: null })
    const again = await registry.acquire(tts, { label: 'GSV 推理服务', task: null })
    expect(again).toBe(first)
    await expect(registry.acquire(tts, { label: '别的', task: null })).rejects.toMatchObject({ status: 409 })
  })
})
