// 任务队列的单元测试：排队、显卡互斥、取消、重试、持久化与重启、插件关闭时的取消、资源占用。
// 数据库用真的（临时文件），任务类型是只在这里存在的“探针”。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { plugin as databasePlugin } from '@cyrano/plugin-database'
import { AppError } from '@cyrano/server-util'
import type { TableHandle, Task, TaskStepContext } from '@cyrano/shared'
import { TaskQueue, taskSchema, type TaskRow } from '../../src/queue'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function openTable(file: string): Promise<{ table: TableHandle<TaskRow>; close(): Promise<void> }> {
  const root = new Context()
  await root.plugin(databasePlugin, { file })
  let table: TableHandle<TaskRow> | undefined
  await root.inject(['database'], (ctx) => {
    table = ctx.database.defineTable<TaskRow>('task_tasks', taskSchema)
  })
  return { table: table!, close: () => root.fiber.dispose() }
}

interface Env {
  dir: string
  queue: TaskQueue
  settled: Task[]
  /** 换一个队列实例，模拟重启：旧的先关掉（运行中的任务留在库里），新的从库里读回来。 */
  restart(): Promise<TaskQueue>
}

async function setup(): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-task-'))
  const settled: Task[] = []
  let db = await openTable(join(dir, 'db.sqlite'))
  const make = () => {
    const queue = new TaskQueue({
      table: db.table,
      logDir: join(dir, 'logs'),
      onSettled: (task) => settled.push(task),
    })
    queue.init()
    return queue
  }
  const env: Env = {
    dir,
    queue: make(),
    settled,
    async restart() {
      await env.queue.close()
      await db.close()
      db = await openTable(join(dir, 'db.sqlite'))
      env.queue = make()
      return env.queue
    },
  }
  cleanups.push(async () => {
    await env.queue.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  return env
}

async function waitFor(check: () => boolean, message = '等待超时'): Promise<void> {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * 探针任务类型：每一步都要等测试手动放行，或者被中止。
 * 记下执行过哪些步骤、同一时刻有几个在跑。
 */
function probe(type = 'probe') {
  const state = {
    runs: [] as string[],
    running: 0,
    maxRunning: 0,
    gates: new Map<string, { resolve(): void; reject(error: unknown): void }>(),
    aborted: [] as string[],
  }
  const key = (task: number, step: string) => `${task}:${step}`
  const definition = {
    type,
    run(context: TaskStepContext<{ note?: string }>) {
      const id = key(context.task.id, context.step)
      state.runs.push(id)
      state.running += 1
      state.maxRunning = Math.max(state.maxRunning, state.running)
      context.log(`探针执行 ${id}`)
      context.progress(0.5)
      return new Promise<void>((resolve, reject) => {
        state.gates.set(id, { resolve, reject })
        context.signal.addEventListener('abort', () => {
          state.aborted.push(id)
          reject(new Error('aborted'))
        })
      }).finally(() => {
        state.running -= 1
        state.gates.delete(id)
      })
    },
  }
  return {
    state,
    definition,
    /** 让某个任务的某一步完成。 */
    async pass(task: number, step: string) {
      await waitFor(() => state.gates.has(key(task, step)), `${key(task, step)} 没有开始`)
      state.gates.get(key(task, step))!.resolve()
    },
    async fail(task: number, step: string, error: unknown) {
      await waitFor(() => state.gates.has(key(task, step)), `${key(task, step)} 没有开始`)
      state.gates.get(key(task, step))!.reject(error)
    },
    started: (task: number, step: string) => state.gates.has(key(task, step)),
  }
}

const twoSteps = [
  { id: 'a', name: '第一步' },
  { id: 'b', name: '第二步' },
]

function enqueue(queue: TaskQueue, targetId = 1, extra: Partial<Parameters<TaskQueue['enqueue']>[0]> = {}) {
  return queue.enqueue({ type: 'probe', target: { type: 'thing', id: targetId }, steps: twoSteps, ...extra })
}

describe('发起与执行', () => {
  it('发起后立即返回排队中的任务，字段齐全', async () => {
    const { queue } = await setup()
    queue.define(probe().definition, 'probe-plugin')
    const task = enqueue(queue, 7)
    expect(task).toMatchObject({
      type: 'probe',
      status: 'queued',
      position: 0,
      error: null,
      target: { type: 'thing', id: 7 },
      startedAt: null,
      finishedAt: null,
      steps: [
        { id: 'a', name: '第一步', status: 'pending', progress: null },
        { id: 'b', name: '第二步', status: 'pending', progress: null },
      ],
    })
    expect(task.id).toBeGreaterThan(0)
    expect(new Date(task.createdAt).toString()).not.toBe('Invalid Date')
  })

  it('按步骤依次执行，报告进度，全部完成即成功', async () => {
    const env = await setup()
    const p = probe()
    env.queue.define(p.definition, 'probe-plugin')
    const task = enqueue(env.queue)

    await waitFor(() => p.started(task.id, 'a'))
    expect(env.queue.get(task.id)).toMatchObject({
      status: 'running',
      position: null,
      steps: [{ status: 'running', progress: 0.5 }, { status: 'pending' }],
    })
    expect(env.queue.get(task.id)!.startedAt).not.toBeNull()

    await p.pass(task.id, 'a')
    await waitFor(() => p.started(task.id, 'b'))
    expect(env.queue.get(task.id)!.steps[0]).toMatchObject({ status: 'done', progress: 1 })

    await p.pass(task.id, 'b')
    await waitFor(() => env.queue.get(task.id)!.status === 'succeeded')
    const done = env.queue.get(task.id)!
    expect(done.steps.map((step) => step.status)).toEqual(['done', 'done'])
    expect(done.finishedAt).not.toBeNull()
    expect(p.state.runs).toEqual([`${task.id}:a`, `${task.id}:b`])
    expect(env.settled.map((t) => [t.id, t.status])).toEqual([[task.id, 'succeeded']])
  })

  it('按条数做的步骤带已完成几条和共几条，别的步骤两项为 null；重试时清掉', async () => {
    const { queue } = await setup()
    let count: ((completed: number, total: number) => void) | undefined
    let finish: (() => void) | undefined
    queue.define(
      {
        type: 'probe',
        run(context) {
          if (context.step !== 'a') return Promise.resolve()
          count = context.count
          return new Promise<void>((resolve) => (finish = resolve))
        },
      },
      null,
    )
    const task = enqueue(queue)
    expect(task.steps.map((step) => [step.completed, step.total])).toEqual([[null, null], [null, null]])
    await waitFor(() => count !== undefined)
    count!(3, 10)
    expect(queue.get(task.id)!.steps[0]).toMatchObject({ completed: 3, total: 10 })
    expect(queue.get(task.id)!.steps[1]).toMatchObject({ completed: null, total: null })
    count!(30, 10)
    expect(queue.get(task.id)!.steps[0]).toMatchObject({ completed: 10, total: 10 })
    finish!()
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(queue.get(task.id)!.steps[0]).toMatchObject({ completed: 10, total: 10 })
  })

  it('进度超出 0 到 1 时截到边界', async () => {
    const { queue } = await setup()
    let report: ((value: number) => void) | undefined
    let finish: (() => void) | undefined
    queue.define(
      {
        type: 'probe',
        run(context) {
          if (context.step !== 'a') return Promise.resolve()
          report = context.progress
          return new Promise<void>((resolve) => (finish = resolve))
        },
      },
      null,
    )
    const task = enqueue(queue)
    await waitFor(() => report !== undefined)
    report!(3)
    expect(queue.get(task.id)!.steps[0]!.progress).toBe(1)
    report!(-1)
    expect(queue.get(task.id)!.steps[0]!.progress).toBe(0)
    finish!()
  })

  it('没登记过的任务类型、没有步骤，都不能发起', async () => {
    const { queue } = await setup()
    expect(() => enqueue(queue)).toThrow()
    queue.define(probe().definition, null)
    expect(() => enqueue(queue, 1, { steps: [] })).toThrow()
  })

  it('任务日志：步骤写的行和队列自己记的起止', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue)
    await p.pass(task.id, 'a')
    await p.pass(task.id, 'b')
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    const lines = queue.log(task.id)
    expect(lines.some((line) => line.includes(`探针执行 ${task.id}:a`))).toBe(true)
    expect(lines.some((line) => line.includes('第一步'))).toBe(true)
    expect(lines.some((line) => line.includes('成功'))).toBe(true)
  })
})

describe('显卡互斥与排队', () => {
  it('一次只跑一个，后发起的排队，位置是前面还有几个（含正在跑的）', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const first = enqueue(queue, 1)
    await waitFor(() => p.started(first.id, 'a'))
    const second = enqueue(queue, 2)
    const third = enqueue(queue, 3)
    expect(queue.get(second.id)).toMatchObject({ status: 'queued', position: 1 })
    expect(queue.get(third.id)).toMatchObject({ status: 'queued', position: 2 })

    await p.pass(first.id, 'a')
    await p.pass(first.id, 'b')
    await waitFor(() => p.started(second.id, 'a'))
    expect(queue.get(first.id)!.status).toBe('succeeded')
    expect(queue.get(third.id)!.position).toBe(1)
    await p.pass(second.id, 'a')
    await p.pass(second.id, 'b')
    await p.pass(third.id, 'a')
    await p.pass(third.id, 'b')
    await waitFor(() => queue.get(third.id)!.status === 'succeeded')
    expect(p.state.maxRunning).toBe(1)
  })

  it('不同任务类型也互斥', async () => {
    const { queue } = await setup()
    const a = probe('probe')
    const b = probe('other')
    queue.define(a.definition, null)
    queue.define(b.definition, null)
    const first = enqueue(queue, 1)
    const second = queue.enqueue({ type: 'other', target: { type: 'x', id: 1 }, steps: twoSteps })
    await waitFor(() => a.started(first.id, 'a'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(b.state.runs).toEqual([])
    expect(queue.get(second.id)!.status).toBe('queued')
    await a.pass(first.id, 'a')
    await a.pass(first.id, 'b')
    await waitFor(() => b.started(second.id, 'a'))
  })
})

describe('失败与重试', () => {
  it('某一步抛出业务错误：任务失败，错误原样记下，后面排队的接着跑', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const first = enqueue(queue, 1)
    const second = enqueue(queue, 2)
    await p.pass(first.id, 'a')
    await p.fail(first.id, 'b', new AppError(502, 'gsv_script_failed', 'GSV 脚本出错', { stderr: 'boom' }))
    await waitFor(() => queue.get(first.id)!.status === 'failed')
    expect(queue.get(first.id)).toMatchObject({
      error: { code: 'gsv_script_failed', message: 'GSV 脚本出错', details: { stderr: 'boom' } },
      steps: [{ status: 'done' }, { status: 'failed' }],
    })
    expect(queue.get(first.id)!.finishedAt).not.toBeNull()
    await waitFor(() => p.started(second.id, 'a'))
  })

  it('抛出普通错误：错误码 task_failed，信息是错误本身', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue)
    await p.fail(task.id, 'a', new Error('磁盘满了'))
    await waitFor(() => queue.get(task.id)!.status === 'failed')
    expect(queue.get(task.id)!.error).toMatchObject({ code: 'task_failed', message: expect.stringContaining('磁盘满了') })
  })

  it('重试失败的任务：排到队尾，已完成的步骤不重做', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue, 1)
    await p.pass(task.id, 'a')
    await p.fail(task.id, 'b', new Error('第一次失败'))
    await waitFor(() => queue.get(task.id)!.status === 'failed')

    const blocker = enqueue(queue, 2)
    await waitFor(() => p.started(blocker.id, 'a'))
    const retried = queue.retry(task.id)
    expect(retried).toMatchObject({
      status: 'queued',
      position: 1,
      error: null,
      finishedAt: null,
      steps: [{ status: 'done', progress: 1 }, { status: 'pending', progress: null }],
    })
    await p.pass(blocker.id, 'a')
    await p.pass(blocker.id, 'b')
    await p.pass(task.id, 'b')
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(p.state.runs.filter((run) => run.startsWith(`${task.id}:`))).toEqual([
      `${task.id}:a`,
      `${task.id}:b`,
      `${task.id}:b`,
    ])
  })

  it('去掉失败任务里没做完的一步（跳过）：之后重试它不再出现，别的步骤照旧', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue, 3, { steps: [...twoSteps, { id: 'c', name: '第三步' }] })
    await p.pass(task.id, 'a')
    await p.fail(task.id, 'b', new Error('b 出错'))
    await waitFor(() => queue.get(task.id)!.status === 'failed')

    const trimmed = queue.dropStep(task.id, 'b')
    expect(trimmed.steps.map((step) => [step.id, step.status])).toEqual([['a', 'done'], ['c', 'pending']])
    expect(queue.get(task.id)!.status).toBe('failed')
    queue.retry(task.id)
    await p.pass(task.id, 'c')
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(p.state.runs.filter((run) => run.startsWith(`${task.id}:`))).toEqual([`${task.id}:a`, `${task.id}:b`, `${task.id}:c`])
  })

  it('去掉步骤的限制：任务得失败或已取消；步骤得存在、没完成；不能把任务去空', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const running = enqueue(queue, 2)
    await waitFor(() => p.started(running.id, 'a'))
    expect(() => queue.dropStep(running.id, 'b')).toThrow(expect.objectContaining({ status: 409, code: 'task_not_retryable' }))
    expect(() => queue.dropStep(999, 'a')).toThrow(expect.objectContaining({ status: 404, code: 'task_not_found' }))
    await p.pass(running.id, 'a')
    await p.fail(running.id, 'b', new Error('b 出错'))
    await waitFor(() => queue.get(running.id)!.status === 'failed')
    expect(() => queue.dropStep(running.id, 'nope')).toThrow(/没有步骤/)
    expect(() => queue.dropStep(running.id, 'a')).toThrow(/已经完成/)
    const single = enqueue(queue, 4, { steps: [{ id: 'a', name: '唯一一步' }] })
    await p.fail(single.id, 'a', new Error('出错'))
    await waitFor(() => queue.get(single.id)!.status === 'failed')
    expect(() => queue.dropStep(single.id, 'a')).toThrow(/只剩这一步/)
  })

  it('只能重试失败或已取消的任务', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const running = enqueue(queue, 1)
    const queued = enqueue(queue, 2)
    await waitFor(() => p.started(running.id, 'a'))
    expect(() => queue.retry(running.id)).toThrow(expect.objectContaining({ status: 409, code: 'task_not_retryable' }))
    expect(() => queue.retry(queued.id)).toThrow(expect.objectContaining({ status: 409, code: 'task_not_retryable' }))
    await p.pass(running.id, 'a')
    await p.pass(running.id, 'b')
    await waitFor(() => queue.get(running.id)!.status === 'succeeded')
    expect(() => queue.retry(running.id)).toThrow(expect.objectContaining({ status: 409, code: 'task_not_retryable' }))
    expect(() => queue.retry(999)).toThrow(expect.objectContaining({ status: 404, code: 'task_not_found' }))
  })

  it('任务类型已不在（所属插件关了）时不能重试', async () => {
    const { queue } = await setup()
    const p = probe()
    const undo = queue.define(p.definition, 'probe-plugin')
    const task = enqueue(queue)
    queue.cancel(task.id)
    undo()
    expect(() => queue.retry(task.id)).toThrow(
      expect.objectContaining({ status: 409, code: 'task_type_unavailable' }),
    )
  })
})

describe('取消', () => {
  it('取消排队中的：直接移出队列，后面的位置前移，从没执行过', async () => {
    const env = await setup()
    const p = probe()
    env.queue.define(p.definition, null)
    const first = enqueue(env.queue, 1)
    const second = enqueue(env.queue, 2)
    const third = enqueue(env.queue, 3)
    await waitFor(() => p.started(first.id, 'a'))
    const cancelled = env.queue.cancel(second.id)
    expect(cancelled).toMatchObject({ status: 'cancelled', position: null })
    expect(cancelled.finishedAt).not.toBeNull()
    expect(env.queue.get(third.id)!.position).toBe(1)
    await p.pass(first.id, 'a')
    await p.pass(first.id, 'b')
    await waitFor(() => p.started(third.id, 'a'))
    expect(p.state.runs.some((run) => run.startsWith(`${second.id}:`))).toBe(false)
    expect(env.settled.find((t) => t.id === second.id)?.status).toBe('cancelled')
  })

  it('取消运行中的：中止执行，正在做的那步回到未完成；等它真正停下后才轮到下一个', async () => {
    const { queue } = await setup()
    let release: (() => void) | undefined
    let stopped = false
    const runs: string[] = []
    queue.define(
      {
        type: 'probe',
        run(context) {
          runs.push(`${context.task.id}:${context.step}`)
          if (context.task.target.id === 2) return Promise.resolve()
          return new Promise<void>((_, reject) => {
            // 收到中止后，过一会儿才真正停下（例如等子进程整组退出）。
            context.signal.addEventListener('abort', () => {
              release = () => {
                stopped = true
                reject(new Error('aborted'))
              }
            })
          })
        },
      },
      null,
    )
    const first = enqueue(queue, 1)
    const second = enqueue(queue, 2)
    await waitFor(() => runs.length === 1)
    const cancelled = queue.cancel(first.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.steps[0]).toMatchObject({ status: 'pending', progress: null })
    await waitFor(() => release !== undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(runs).toEqual([`${first.id}:a`])
    expect(queue.get(second.id)!.status).toBe('queued')
    release!()
    await waitFor(() => queue.get(second.id)!.status === 'succeeded')
    expect(stopped).toBe(true)
    expect(queue.get(first.id)!.status).toBe('cancelled')
  })

  it('取消后重试：从没做完的那步接着做', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue)
    await p.pass(task.id, 'a')
    await waitFor(() => p.started(task.id, 'b'))
    queue.cancel(task.id)
    await waitFor(() => p.state.aborted.includes(`${task.id}:b`))
    queue.retry(task.id)
    await p.pass(task.id, 'b')
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(p.state.runs).toEqual([`${task.id}:a`, `${task.id}:b`, `${task.id}:b`])
  })

  it('已结束的任务不能取消，不存在的任务 404', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue)
    queue.cancel(task.id)
    expect(() => queue.cancel(task.id)).toThrow(expect.objectContaining({ status: 409, code: 'task_not_cancellable' }))
    expect(() => queue.cancel(12345)).toThrow(expect.objectContaining({ status: 404, code: 'task_not_found' }))
  })
})

describe('插件关闭时取消它的任务', () => {
  it('按所属插件取消排队中和运行中的任务，别的插件的任务不受影响', async () => {
    const { queue } = await setup()
    const mine = probe('mine')
    const theirs = probe('theirs')
    queue.define(mine.definition, 'plugin-a')
    queue.define(theirs.definition, 'plugin-b')
    const running = queue.enqueue({ type: 'mine', target: { type: 'x', id: 1 }, steps: twoSteps })
    const waiting = queue.enqueue({ type: 'mine', target: { type: 'x', id: 2 }, steps: twoSteps })
    const other = queue.enqueue({ type: 'theirs', target: { type: 'x', id: 3 }, steps: twoSteps })
    await waitFor(() => mine.started(running.id, 'a'))

    queue.cancelOwnedBy('plugin-a')
    expect(queue.get(running.id)!.status).toBe('cancelled')
    expect(queue.get(waiting.id)!.status).toBe('cancelled')
    await waitFor(() => mine.state.aborted.includes(`${running.id}:a`))
    await waitFor(() => theirs.started(other.id, 'a'))
    expect(queue.get(other.id)!.status).toBe('running')
  })

  it('任务类型的登记被撤销而没有先取消（例如所属插件意外停下）：运行中的中止并记为中断', async () => {
    const { queue } = await setup()
    const p = probe()
    const undo = queue.define(p.definition, 'plugin-a')
    const task = enqueue(queue)
    const waiting = enqueue(queue, 2)
    await waitFor(() => p.started(task.id, 'a'))
    undo()
    await waitFor(() => p.state.aborted.includes(`${task.id}:a`))
    expect(queue.get(task.id)).toMatchObject({ status: 'failed', error: { code: 'interrupted' } })
    // 排队中的留着，等类型重新登记后接着跑。
    expect(queue.get(waiting.id)!.status).toBe('queued')
    queue.define(p.definition, 'plugin-a')
    await waitFor(() => p.started(waiting.id, 'a'))
  })
})

describe('持久化与重启', () => {
  it('重启后：排队中的保留并继续排，运行中的标为失败、错误码 interrupted', async () => {
    const env = await setup()
    const p = probe()
    env.queue.define(p.definition, 'plugin-a')
    const running = enqueue(env.queue, 1, { payload: { note: '参数' } })
    const waiting = enqueue(env.queue, 2, { payload: { note: '排队的参数' } })
    await p.pass(running.id, 'a')
    await waitFor(() => p.started(running.id, 'b'))

    const queue = await env.restart()
    // 关闭时运行中的被中止，但不记为取消。
    expect(p.state.aborted).toContain(`${running.id}:b`)
    expect(queue.get(running.id)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
      steps: [{ status: 'done' }, { status: 'failed' }],
    })
    expect(queue.get(waiting.id)).toMatchObject({ status: 'queued', position: 0 })
    expect(queue.log(running.id).some((line) => line.includes(`探针执行 ${running.id}:a`))).toBe(true)

    // 类型登记之前排队的不会动；登记后接着跑，参数原样取回。
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(queue.get(waiting.id)!.status).toBe('queued')
    const payloads: unknown[] = []
    const p2 = probe()
    queue.define(
      {
        type: 'probe',
        run(context) {
          payloads.push(context.payload)
          return p2.definition.run(context)
        },
      },
      'plugin-a',
    )
    await p2.pass(waiting.id, 'a')
    await p2.pass(waiting.id, 'b')
    await waitFor(() => queue.get(waiting.id)!.status === 'succeeded')
    expect(payloads[0]).toEqual({ note: '排队的参数' })

    // 中断的任务能重试，从没做完的那步接着做。
    queue.retry(running.id)
    await p2.pass(running.id, 'b')
    await waitFor(() => queue.get(running.id)!.status === 'succeeded')
    expect(p2.state.runs.filter((run) => run.startsWith(`${running.id}:`))).toEqual([`${running.id}:b`])
  })

  it('已结束的任务重启后原样保留，编号继续往上涨', async () => {
    const env = await setup()
    const p = probe()
    env.queue.define(p.definition, null)
    const task = enqueue(env.queue)
    await p.pass(task.id, 'a')
    await p.fail(task.id, 'b', new AppError(422, 'bad_thing', '坏了'))
    await waitFor(() => env.queue.get(task.id)!.status === 'failed')
    const before = env.queue.get(task.id)
    const queue = await env.restart()
    expect(queue.get(task.id)).toEqual(before)
    queue.define(p.definition, null)
    expect(enqueue(queue).id).toBeGreaterThan(task.id)
  })
})

describe('列表与资源占用', () => {
  it('列表按新到旧，可按状态（可多个）、类型筛选，分页', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    queue.define(probe('other').definition, null)
    const a = enqueue(queue, 1)
    const b = enqueue(queue, 2)
    const c = queue.enqueue({ type: 'other', target: { type: 'x', id: 1 }, steps: twoSteps })
    await waitFor(() => p.started(a.id, 'a'))
    queue.cancel(b.id)

    expect(queue.list({ page: 1, size: 20 })).toMatchObject({ page: 1, size: 20, total: 3 })
    expect(queue.list({ page: 1, size: 20 }).items.map((t) => t.id)).toEqual([c.id, b.id, a.id])
    expect(queue.list({ page: 1, size: 2 }).items.map((t) => t.id)).toEqual([c.id, b.id])
    expect(queue.list({ page: 2, size: 2 }).items.map((t) => t.id)).toEqual([a.id])
    expect(queue.list({ page: 1, size: 20, status: ['cancelled'] }).items.map((t) => t.id)).toEqual([b.id])
    expect(queue.list({ page: 1, size: 20, status: ['queued', 'running'] }).items.map((t) => t.id)).toEqual([c.id, a.id])
    expect(queue.list({ page: 1, size: 20, type: 'other' }).items.map((t) => t.id)).toEqual([c.id])
    expect(queue.list({ page: 1, size: 20, type: 'other', status: ['running'] }).total).toBe(0)
  })

  it('排队中或运行中的任务所属的资源和用到的资源都算被占用，结束后释放', async () => {
    const { queue } = await setup()
    const p = probe()
    queue.define(p.definition, null)
    const task = enqueue(queue, 5, {
      uses: [
        { type: 'character', id: 1 },
        { type: 'model', id: 2 },
      ],
    })
    const waiting = enqueue(queue, 6, { uses: [{ type: 'character', id: 1 }] })
    expect(queue.usersOf({ type: 'thing', id: 5 }).map((t) => t.id)).toEqual([task.id])
    expect(queue.usersOf({ type: 'character', id: 1 }).map((t) => t.id)).toEqual([task.id, waiting.id])
    expect(queue.usersOf({ type: 'model', id: 2 }).map((t) => t.id)).toEqual([task.id])
    expect(queue.usersOf({ type: 'model', id: 3 })).toEqual([])
    expect(queue.usersOf({ type: 'reference', id: 2 })).toEqual([])

    queue.cancel(waiting.id)
    await p.pass(task.id, 'a')
    await p.pass(task.id, 'b')
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(queue.usersOf({ type: 'character', id: 1 })).toEqual([])
  })
})
