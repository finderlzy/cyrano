// 前端公共的任务轮询，按 docs/api.md 2.2 节：
// 有任务在排队或运行时每隔一两秒读一次；没有就停，离开页面（不再订阅）也停；
// 每次读到的是完整的任务对象，直接替换本地那一份；进入页面先读一次列表，据此决定要不要轮询。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task, TaskStatus } from '@cyrano/shared'
import {
  TaskStore,
  taskPositionLabel,
  taskStatusLabel,
  taskTypeLabel,
  progressPercent,
  taskTitle,
  taskCounts,
  taskEntryLabel,
  taskOverallPercent,
  taskErrorText,
  sortTasksForPopover,
  unseenFailedIds,
  markFailedSeen,
  readIdParam,
} from '@cyrano/client-util'

function task(id: number, status: TaskStatus, extra: Partial<Task> = {}): Task {
  return {
    id,
    type: 'probe',
    status,
    position: status === 'queued' ? 0 : null,
    steps: [{ id: 'a', name: '第一步', status: status === 'running' ? 'running' : 'pending', progress: null, completed: null, total: null }],
    error: null,
    target: { type: 'thing', id },
    belongsTo: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...extra,
  }
}

/** 假的后端：按编号返回当前的任务，记下每次请求。 */
function backend(initial: Task[]) {
  const tasks = new Map(initial.map((item) => [item.id, item]))
  const calls: string[] = []
  return {
    tasks,
    calls,
    fetchTask: vi.fn(async (id: number) => {
      calls.push(`get:${id}`)
      const found = tasks.get(id)
      if (!found) throw new Error('not found')
      return { ...found }
    }),
    fetchList: vi.fn(async (query: string) => {
      calls.push(`list:${query}`)
      const items = [...tasks.values()].sort((a, b) => b.id - a.id)
      return { items, page: 1, size: 20, total: items.length }
    }),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const flush = () => vi.advanceTimersByTimeAsync(0)

describe('任务轮询', () => {
  it('没人订阅时不发请求', async () => {
    const api = backend([task(1, 'running')])
    const store = new TaskStore(api)
    store.set(task(1, 'running'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.calls).toEqual([])
  })

  it('订阅了运行中的任务：每 1.5 秒读一次，读到的整个替换本地那份', async () => {
    const api = backend([task(1, 'running')])
    const store = new TaskStore(api)
    store.set(task(1, 'running'))
    const seen: Array<Task | undefined> = []
    const stop = store.watch([1], () => seen.push(store.get(1)))

    await vi.advanceTimersByTimeAsync(1499)
    expect(api.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(api.calls).toEqual(['get:1'])

    api.tasks.set(1, task(1, 'running', { steps: [{ id: 'a', name: '第一步', status: 'running', progress: 0.5, completed: null, total: null }] }))
    await vi.advanceTimersByTimeAsync(1500)
    expect(api.calls).toEqual(['get:1', 'get:1'])
    expect(store.get(1)!.steps[0]!.progress).toBe(0.5)
    expect(seen.length).toBeGreaterThan(0)
    stop()
  })

  it('任务结束后就停', async () => {
    const api = backend([task(1, 'running')])
    const store = new TaskStore(api)
    store.set(task(1, 'running'))
    const stop = store.watch([1], () => {})
    api.tasks.set(1, task(1, 'succeeded'))
    await vi.advanceTimersByTimeAsync(1500)
    expect(store.get(1)!.status).toBe('succeeded')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.calls).toEqual(['get:1'])
    stop()
  })

  it('取消订阅（离开页面）就停', async () => {
    const api = backend([task(1, 'queued')])
    const store = new TaskStore(api)
    store.set(task(1, 'queued'))
    const stop = store.watch([1], () => {})
    await vi.advanceTimersByTimeAsync(1500)
    stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.calls).toEqual(['get:1'])
  })

  it('只读还没结束的任务；多处订阅同一个任务也只读一次', async () => {
    const api = backend([task(1, 'running'), task(2, 'succeeded'), task(3, 'queued')])
    const store = new TaskStore(api)
    for (const item of api.tasks.values()) store.set(item)
    const a = store.watch([1, 2, 3], () => {})
    const b = store.watch([1], () => {})
    await vi.advanceTimersByTimeAsync(1500)
    expect([...api.calls].sort()).toEqual(['get:1', 'get:3'])
    a()
    b()
  })

  it('结束的任务被重试（本地换成排队中的）后，重新开始轮询', async () => {
    const api = backend([task(1, 'failed')])
    const store = new TaskStore(api)
    store.set(task(1, 'failed'))
    const stop = store.watch([1], () => {})
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.calls).toEqual([])

    api.tasks.set(1, task(1, 'queued'))
    store.set(task(1, 'queued'))
    await vi.advanceTimersByTimeAsync(1500)
    expect(api.calls).toEqual(['get:1'])
    stop()
  })

  it('上一轮请求没回来不会开下一轮', async () => {
    const api = backend([task(1, 'running')])
    let release: (() => void) | undefined
    api.fetchTask.mockImplementationOnce(
      (id: number) =>
        new Promise<Task>((resolve) => {
          api.calls.push(`get:${id}`)
          release = () => resolve(task(1, 'running'))
        }),
    )
    const store = new TaskStore(api)
    store.set(task(1, 'running'))
    const stop = store.watch([1], () => {})
    await vi.advanceTimersByTimeAsync(6000)
    expect(api.calls).toEqual(['get:1'])
    release!()
    await vi.advanceTimersByTimeAsync(1500)
    expect(api.calls).toEqual(['get:1', 'get:1'])
    stop()
  })

  it('读失败不打断轮询，下一轮接着读', async () => {
    const api = backend([task(1, 'running')])
    api.fetchTask.mockRejectedValueOnce(new Error('网络断了'))
    const store = new TaskStore(api)
    store.set(task(1, 'running'))
    const stop = store.watch([1], () => {})
    await vi.advanceTimersByTimeAsync(1500)
    expect(store.get(1)!.status).toBe('running')
    api.tasks.set(1, task(1, 'succeeded'))
    await vi.advanceTimersByTimeAsync(1500)
    expect(store.get(1)!.status).toBe('succeeded')
    stop()
  })
})

describe('进入页面先读列表', () => {
  it('列表里有排队或运行中的任务才开始轮询', async () => {
    const api = backend([task(1, 'succeeded'), task(2, 'running')])
    const store = new TaskStore(api)
    const list = await store.loadList('status=queued,running')
    expect(list.items.map((item) => item.id)).toEqual([2, 1])
    expect(store.get(1)!.status).toBe('succeeded')
    const stop = store.watch(list.items.map((item) => item.id), () => {})
    await vi.advanceTimersByTimeAsync(1500)
    expect(api.calls).toEqual(['list:status=queued,running', 'get:2'])
    stop()
  })

  it('全是已结束的任务就不轮询', async () => {
    const api = backend([task(1, 'succeeded'), task(2, 'cancelled')])
    const store = new TaskStore(api)
    const list = await store.loadList('')
    const stop = store.watch(list.items.map((item) => item.id), () => {})
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.calls).toEqual(['list:'])
    stop()
  })

  it('订阅时本地还没有的任务先读一次', async () => {
    const api = backend([task(5, 'succeeded')])
    const store = new TaskStore(api)
    const stop = store.watch([5], () => {})
    await flush()
    expect(api.calls).toEqual(['get:5'])
    expect(store.get(5)!.status).toBe('succeeded')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.calls).toEqual(['get:5'])
    stop()
  })
})

describe('显示文字', () => {
  it('状态、类型、排队位置、进度', () => {
    expect(taskStatusLabel('queued')).toBe('排队中')
    expect(taskStatusLabel('running')).toBe('运行中')
    expect(taskStatusLabel('succeeded')).toBe('成功')
    expect(taskStatusLabel('failed')).toBe('失败')
    expect(taskStatusLabel('cancelled')).toBe('已取消')
    expect(taskTypeLabel('preprocess')).toBe('清洗')
    expect(taskTypeLabel('training')).toBe('训练')
    expect(taskTypeLabel('inference')).toBe('推理')
    expect(taskTypeLabel('probe')).toBe('probe')
    expect(taskPositionLabel(task(1, 'queued', { position: 0 }))).toBe('即将开始')
    expect(taskPositionLabel(task(1, 'queued', { position: 2 }))).toBe('前面还有 2 个任务')
    expect(taskPositionLabel(task(1, 'running'))).toBeNull()
    expect(progressPercent(null)).toBeNull()
    expect(progressPercent(0.256)).toBe(26)
    expect(progressPercent(1)).toBe(100)
  })
})

describe('任务入口和浮层用的显示规则', () => {
  const steps = (...statuses: Array<[Task['steps'][number]['status'], number | null]>): Task['steps'] =>
    statuses.map(([status, progress], index) => ({ id: `s${index}`, name: `步骤${index}`, status, progress, completed: null, total: null }))

  it('任务标题用用户认得的叫法，没见过的类型原样显示', () => {
    expect(taskTitle('preprocess')).toBe('清洗')
    expect(taskTitle('training')).toBe('GSV 训练')
    expect(taskTitle('inference')).toBe('GSV 推理')
    expect(taskTitle('rvc-training')).toBe('RVC 训练')
    expect(taskTitle('rvc-inference')).toBe('RVC 变声')
    expect(taskTitle('dubbing')).toBe('配音合成')
    expect(taskTitle('dubbing-recognize')).toBe('识别台词')
    expect(taskTitle('export')).toBe('导出')
    expect(taskTitle('probe')).toBe('probe')
  })

  it('入口数字：运行中几个、排队几个、出错几个；没有任务时写没有任务', () => {
    const tasks = [task(1, 'running'), task(2, 'queued'), task(3, 'queued'), task(4, 'failed'), task(5, 'succeeded'), task(6, 'cancelled')]
    expect(taskCounts(tasks)).toEqual({ running: 1, queued: 2, failed: 1 })
    expect(taskEntryLabel({ running: 1, queued: 2, failed: 1 })).toBe('运行中 1 · 排队 2')
    expect(taskEntryLabel({ running: 0, queued: 0, failed: 1 })).toBe('出错 1')
    expect(taskEntryLabel({ running: 0, queued: 0, failed: 0 })).toBe('没有任务')
    expect(taskEntryLabel({ running: 2, queued: 0, failed: 0 })).toBe('运行中 2 · 排队 0')
  })

  it('整个任务的完成比例：已完成的步骤加上正在做的那步的进度；没有数据时为 null', () => {
    expect(taskOverallPercent(task(1, 'succeeded', { steps: steps(['done', 1], ['done', 1]) }))).toBe(100)
    expect(taskOverallPercent(task(1, 'running', { steps: steps(['done', 1], ['running', 0.5]) }))).toBe(75)
    expect(taskOverallPercent(task(1, 'running', { steps: steps(['running', null], ['pending', null]) }))).toBe(0)
    expect(taskOverallPercent(task(1, 'queued', { steps: steps(['pending', null]) }))).toBeNull()
    expect(taskOverallPercent(task(1, 'failed', { steps: steps(['done', 1], ['failed', null]) }))).toBe(50)
  })

  it('出错文字：说明在哪一步、出了什么；没有失败步骤时只给原因', () => {
    const failed = task(1, 'failed', {
      steps: steps(['done', 1], ['failed', null]),
      error: { code: 'x', message: '结果里有无效数值', details: {} },
    })
    expect(taskErrorText(failed)).toBe('步骤1出错：结果里有无效数值')
    const bare = task(2, 'failed', { error: { code: 'x', message: '连不上计算容器', details: {} } })
    expect(taskErrorText({ ...bare, steps: [] })).toBe('连不上计算容器')
    const already = task(3, 'failed', {
      steps: steps(['failed', null]),
      error: { code: 'x', message: '步骤0在 a.wav 出错', details: {} },
    })
    expect(taskErrorText(already)).toBe('步骤0在 a.wav 出错')
    expect(taskErrorText(task(4, 'running'))).toBeNull()
  })

  it('浮层里先放运行中的，再排队的（按排队先后），再出错的，其余在后，其余各类按新到旧', () => {
    const list = [task(1, 'succeeded'), task(2, 'failed'), task(3, 'queued'), task(4, 'running'), task(5, 'queued'), task(6, 'failed')]
    expect(sortTasksForPopover(list).map((item) => item.id)).toEqual([4, 3, 5, 6, 2, 1])
  })

  it('失败任务看过就不再标红，新的失败才再提醒', () => {
    const list = [task(1, 'failed'), task(2, 'succeeded'), task(3, 'failed')]
    const seen = new Set([1])
    expect(unseenFailedIds(list, seen)).toEqual([3])
    expect(unseenFailedIds(list, new Set([1, 3]))).toEqual([])
    expect(markFailedSeen(seen, list)).toEqual(new Set([1, 3]))
    const settled = new Set([1, 3])
    expect(markFailedSeen(settled, list)).toBe(settled)
  })

  it('从地址的查询串里取编号，不合法为 null', () => {
    expect(readIdParam('?id=3', 'id')).toBe(3)
    expect(readIdParam('?a=1&id=12', 'id')).toBe(12)
    expect(readIdParam('', 'id')).toBeNull()
    expect(readIdParam('?id=abc', 'id')).toBeNull()
    expect(readIdParam('?id=0', 'id')).toBeNull()
    expect(readIdParam('?id=-2', 'id')).toBeNull()
  })
})
