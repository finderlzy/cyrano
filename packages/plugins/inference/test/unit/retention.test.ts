// 推理记录按时间自动清理：保留天数怎么取、一次清理删哪些、多久清一次。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  defaultRetentionDays,
  resolveRetentionDays,
  scheduleRetention,
  sweepExpired,
} from '../../src/retention'

describe('保留天数', () => {
  it('没写取默认的 7 天', () => {
    expect(defaultRetentionDays).toBe(7)
    expect(resolveRetentionDays({}, () => {})).toBe(7)
  })

  it('写了正数就用它，可以是小数', () => {
    expect(resolveRetentionDays({ retentionDays: 30 }, () => {})).toBe(30)
    expect(resolveRetentionDays({ retentionDays: 0.5 }, () => {})).toBe(0.5)
  })

  it('写得不对（不是正数）时提醒一声，按默认值', () => {
    for (const bad of [0, -1, '7', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const warn = vi.fn()
      expect(resolveRetentionDays({ retentionDays: bad }, warn)).toBe(7)
      expect(warn).toHaveBeenCalledOnce()
    }
  })
})

// 假的存储：记录是 编号 → 发起时间。
function fakeStore(records: Record<number, string>) {
  const rows = new Map(Object.entries(records).map(([id, at]) => [Number(id), new Date(at)]))
  return {
    rows,
    createdBefore: (cutoff: Date) => [...rows].filter(([, at]) => at < cutoff).map(([id]) => id),
    remove: vi.fn(async (id: number) => {
      rows.delete(id)
    }),
  }
}

describe('一次清理', () => {
  it('删掉发起超过保留天数的记录，排队或进行中的不删', async () => {
    const store = fakeStore({
      1: '2026-01-01T00:00:00Z',
      2: '2026-01-05T00:00:00Z',
      3: '2026-01-07T23:00:00Z',
      4: '2026-01-08T00:00:00Z',
    })
    const removed = await sweepExpired({
      store,
      retentionDays: 7,
      inUse: (id) => id === 2,
      now: new Date('2026-01-15T00:00:00Z'),
    })
    expect(removed).toEqual([1, 3])
    expect([...store.rows.keys()]).toEqual([2, 4])
  })

  it('删一条出错不影响其余的', async () => {
    const store = fakeStore({ 1: '2026-01-01T00:00:00Z', 2: '2026-01-01T00:00:00Z' })
    store.remove.mockImplementationOnce(async () => {
      throw new Error('磁盘坏了')
    })
    const warn = vi.fn()
    const removed = await sweepExpired({
      store,
      retentionDays: 7,
      inUse: () => false,
      now: new Date('2026-02-01T00:00:00Z'),
      warn,
    })
    expect(removed).toEqual([2])
    expect(warn).toHaveBeenCalledOnce()
  })
})

describe('定时清理', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('每小时清一次；停下后不再清', async () => {
    vi.setSystemTime(new Date('2026-01-08T00:30:00Z'))
    const store = fakeStore({ 1: '2026-01-01T00:00:00Z', 2: '2026-01-01T01:45:00Z', 3: '2026-01-01T03:00:00Z' })
    const stop = scheduleRetention({ store, retentionDays: 7, inUse: () => false })
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 1)
    expect([...store.rows.keys()]).toEqual([1, 2, 3])
    await vi.advanceTimersByTimeAsync(1)
    expect([...store.rows.keys()]).toEqual([2, 3])

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect([...store.rows.keys()]).toEqual([3])

    stop()
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
    expect([...store.rows.keys()]).toEqual([3])
  })
})
