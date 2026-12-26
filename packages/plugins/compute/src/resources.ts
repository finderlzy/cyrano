// 资源租约：显卡、常驻推理服务、计算端工作区这三种寿命比任务长的占用都在这里登记。
// 占用时登记，持有者定期续约，到期没人续约才算释放；谁占着什么，随时能问。
//
// 显卡有独占（训练）和共用（推理服务、变声）两种占法：
// 独占申请先和计算端对账，再让能让出的占用让出，让不出的就等；共用申请遇到独占直接报错，不排队。
// 租约只在内存里：宿主重启后没有任务在跑，也就没有该持有的租约，计算端残留的东西由下次独占申请时的对账收拾。
import { randomUUID } from 'node:crypto'
import {
  ErrorCodes,
  type AcquireOptions,
  type Lease,
  type LeaseHandle,
  type ResourceKey,
  type ResourceRegistry as ResourceRegistryApi,
} from '@cyrano/shared'
import { AppError, currentTask } from '@cyrano/server-util'
import { ProcessError } from '@cyrano/server-util/process'

/** 租约的默认到期时长。 */
export const LEASE_TTL_MS = 60_000

/** 对账和清理时要问、要动计算端的几件事，由计算端客户端提供。 */
export interface ResourceProbe {
  /** 计算端上在跑（含启动中）的常驻服务名。 */
  services(): Promise<string[]>
  stopService(name: string): Promise<void>
  /** 计算端上有进程在跑的工作区编号；计算端不报就是空的。 */
  workspaces(): Promise<string[]>
  /** data 是申请时记下的附带信息（含当时的计算端地址），地址已经换了的由实现决定要不要动。 */
  deleteWorkspace(id: string, data: Record<string, unknown>): Promise<void>
}

export interface ResourceRegistryOptions {
  probe: ResourceProbe
  /** 现在的毫秒数；测试里换成假的时钟。 */
  clock?: () => number
  /** 为假时不起自动续约和到期检查的定时器，由测试手动调 sweep 和 renew。默认真。 */
  timers?: boolean
  /** 到期检查的间隔，默认五秒。 */
  checkMs?: number
  /** 写一行服务端日志。 */
  info?: (message: string) => void
  warn?: (message: string, error?: unknown) => void
}

interface Held {
  lease: Lease
  handle: LeaseHandle
  ttlMs: number
  expiresMs: number
  revoke?: (reason: string) => Promise<void>
  /** 自动续约的定时器；常驻服务在被计算端状态看到之前也靠它撑着（启动要下模型，可能很久）。 */
  timer: ReturnType<typeof setInterval> | null
  /** 常驻服务：计算端的状态里见到过它在跑。见到之后改由状态轮询续约。 */
  seen: boolean
  released: boolean
  key: string
}

// 常驻服务和工作区各自只有一份，按名字或编号找；显卡共用时可以有很多份，按租约编号找。
const keyOf = (resource: ResourceKey, leaseId = ''): string =>
  resource.kind === 'gpu' ? `gpu:${leaseId}` : resource.kind === 'service' ? `service:${resource.name}` : `workspace:${resource.id}`

const cancelled = () => new ProcessError('cancelled', '已中止')

export class ResourceRegistry implements ResourceRegistryApi {
  private readonly held = new Map<string, Held>()
  // 有租约放开时要叫醒的等待者。
  private readonly waiters = new Set<() => void>()
  private readonly clock: () => number
  private readonly timers: boolean
  private checker: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: ResourceRegistryOptions) {
    this.clock = options.clock ?? Date.now
    this.timers = options.timers ?? true
    if (this.timers) {
      this.checker = setInterval(() => void this.sweep(), options.checkMs ?? 5000)
      this.checker.unref()
    }
  }

  list(): Lease[] {
    return [...this.held.values()].map((item) => structuredClone(item.lease))
  }

  async acquire(resource: ResourceKey, options: AcquireOptions): Promise<LeaseHandle> {
    const holder = {
      task: options.task !== undefined ? options.task : (currentTask()?.id ?? null),
      label: options.label,
    }
    const signal = options.signal ?? currentTask()?.signal
    if (signal?.aborted) throw cancelled()

    if (resource.kind === 'workspace') {
      return this.held.get(keyOf(resource))?.handle ?? this.insert(resource, null, holder, options)
    }

    if (resource.kind === 'service') {
      const existing = this.held.get(keyOf(resource))
      if (existing) {
        if (existing.lease.holder.label === holder.label && existing.lease.holder.task === holder.task) return existing.handle
        throw AppError.conflict(`常驻服务 ${resource.name} 已被“${existing.lease.holder.label}”占用`, ErrorCodes.resourceInUse, {
          service: resource.name,
        })
      }
      this.rejectIfExclusive()
      return this.insert(resource, 'shared', holder, options)
    }

    if (!options.gpu) throw new Error('申请显卡要说明是独占还是共用')
    if (options.gpu === 'shared') {
      this.rejectIfExclusive()
      return this.insert(resource, 'shared', holder, options)
    }
    return this.acquireExclusive(resource, holder, options, signal)
  }

  async using<T>(resource: ResourceKey, options: AcquireOptions, fn: (lease: LeaseHandle) => Promise<T>): Promise<T> {
    const lease = await this.acquire(resource, options)
    try {
      return await fn(lease)
    } finally {
      await lease.release()
    }
  }

  async releaseHeldBy(task: number): Promise<void> {
    for (const item of [...this.held.values()]) {
      if (item.lease.holder.task === task) await this.drop(item, '任务已结束')
    }
  }

  /**
   * 计算端状态里见到的常驻服务：在跑的续约。
   * 超过到期时长没被见到的服务租约由 sweep 去掉（它已经停了，或连不上）。
   */
  observeServices(running: string[]): void {
    for (const item of this.held.values()) {
      const { resource } = item.lease
      if (resource.kind !== 'service' || !running.includes(resource.name)) continue
      item.seen = true
      this.stopTimer(item)
      this.renewHeld(item)
    }
  }

  /** 到期检查：显卡租约到期记一条警告，工作区租约到期让计算端删掉它，服务租约到期说明它已经停了，直接去掉。 */
  async sweep(): Promise<void> {
    const now = this.clock()
    for (const item of [...this.held.values()]) {
      if (item.expiresMs > now) continue
      const { resource, holder } = item.lease
      if (resource.kind === 'gpu') this.options.warn?.(`显卡租约到期没有续约，视为放开：${holder.label}`)
      else this.options.info?.(`租约到期：${holder.label}`)
      await this.drop(item, '租约到期')
    }
  }

  /** 关闭：停掉所有定时器，不再续约。 */
  dispose(): void {
    if (this.checker) clearInterval(this.checker)
    this.checker = null
    for (const item of this.held.values()) this.stopTimer(item)
  }

  // ---- 独占显卡 ----

  private async acquireExclusive(
    resource: ResourceKey,
    holder: Lease['holder'],
    options: AcquireOptions,
    signal: AbortSignal | undefined,
  ): Promise<LeaseHandle> {
    await this.reconcile()
    let waitingFor: string | null = null
    for (;;) {
      if (signal?.aborted) throw cancelled()
      const others = [...this.held.values()].filter((item) => item.lease.gpu !== null)
      // 没有别的占用就在这里登记：检查和登记之间不隔 await，两个独占申请不会同时通过。
      if (!others.length) return this.insert(resource, 'exclusive', holder, options)
      const revocable = others.find((item) => item.revoke)
      if (revocable) {
        await this.revokeOne(revocable, `${holder.label}要独占显卡`)
        continue
      }
      const blocker = others[0]!.lease.holder.label
      if (waitingFor !== blocker) {
        waitingFor = blocker
        this.say(`等显卡空出来：被“${blocker}”占着`)
      }
      await this.waitChange(signal)
    }
  }

  // 和计算端对账：计算端在跑、本机没登记的常驻服务停掉，有进程在跑而无人认领的工作区删掉。
  // 这些是宿主重启之前留下的，或者管理它们的一方已经不记得它们了。对不上账也不拦申请：连不上的话后面自然会失败。
  private async reconcile(): Promise<void> {
    const { probe } = this.options
    try {
      for (const name of await probe.services()) {
        if (this.held.has(keyOf({ kind: 'service', name }))) continue
        this.say(`计算端上有没人认领的常驻服务 ${name}，停掉它`)
        await probe.stopService(name)
      }
      for (const id of await probe.workspaces()) {
        if (this.held.has(keyOf({ kind: 'workspace', id }))) continue
        this.say(`计算端上有没人认领的工作区 ${id}，删掉它`)
        await probe.deleteWorkspace(id, {})
      }
    } catch (error) {
      this.options.warn?.('和计算端对账失败', error)
    }
  }

  private async revokeOne(item: Held, reason: string): Promise<void> {
    this.say(`让出显卡：${item.lease.holder.label}`)
    await item.revoke!(reason)
    await this.drop(item, '被要走')
  }

  // ---- 登记和放开 ----

  private rejectIfExclusive(): void {
    const exclusive = [...this.held.values()].find((item) => item.lease.gpu === 'exclusive')
    if (!exclusive) return
    throw AppError.conflict(`显卡正被“${exclusive.lease.holder.label}”占用`, ErrorCodes.gpuBusy, {
      holder: exclusive.lease.holder,
    })
  }

  private insert(resource: ResourceKey, gpu: Lease['gpu'], holder: Lease['holder'], options: AcquireOptions): LeaseHandle {
    const ttlMs = options.ttlMs ?? LEASE_TTL_MS
    const now = this.clock()
    const lease: Lease = {
      id: randomUUID(),
      resource,
      gpu,
      holder,
      revocable: options.revoke !== undefined,
      acquiredAt: new Date(now).toISOString(),
      renewedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      data: { ...options.data },
    }
    const item: Held = { lease, handle: null as never, ttlMs, expiresMs: now + ttlMs, revoke: options.revoke, timer: null, seen: false, released: false, key: keyOf(resource, lease.id) }
    item.handle = {
      get lease() {
        return structuredClone(lease)
      },
      renew: () => this.renewHeld(item),
      update: (data) => {
        Object.assign(lease.data, data)
      },
      release: () => this.drop(item, '已放开'),
    }
    this.held.set(item.key, item)
    if (this.timers) {
      item.timer = setInterval(() => this.renewHeld(item), Math.max(1, Math.floor(ttlMs / 3)))
      item.timer.unref()
    }
    if (resource.kind !== 'workspace') this.say(`占用显卡：${holder.label}`)
    return item.handle
  }

  private renewHeld(item: Held): void {
    if (item.released) return
    const now = this.clock()
    item.expiresMs = now + item.ttlMs
    item.lease.renewedAt = new Date(now).toISOString()
    item.lease.expiresAt = new Date(item.expiresMs).toISOString()
  }

  private stopTimer(item: Held): void {
    if (item.timer) clearInterval(item.timer)
    item.timer = null
  }

  // 放开：幂等。工作区的租约放开时删掉计算端那一侧的工作区，所以工作区只由租约决定何时删。
  private async drop(item: Held, why: string): Promise<void> {
    if (item.released) return
    item.released = true
    this.stopTimer(item)
    if (this.held.get(item.key) === item) this.held.delete(item.key)
    if (item.lease.resource.kind !== 'workspace') this.say(`放开显卡：${item.lease.holder.label}（${why}）`)
    for (const wake of [...this.waiters]) wake()
    if (item.lease.resource.kind === 'workspace') {
      await this.options.probe.deleteWorkspace(item.lease.resource.id, item.lease.data).catch(() => undefined)
    }
  }

  private waitChange(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => {
        this.waiters.delete(wake)
        signal?.removeEventListener('abort', abort)
      }
      const wake = () => {
        done()
        resolve()
      }
      const abort = () => {
        done()
        reject(cancelled())
      }
      this.waiters.add(wake)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  // 同一句话写进当前任务的日志和服务端日志。
  private say(message: string): void {
    currentTask()?.log(message)
    this.options.info?.(message)
  }
}
