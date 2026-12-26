// 任务队列给出的计数、总进度、剩余时间，以及任务记下的信息（notes）和 inspect。
// 时钟是假的，剩余时间的估算由测试推着走。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { plugin as databasePlugin } from '@cyrano/plugin-database'
import type { TableHandle, TaskStepContext } from '@cyrano/shared'
import { currentTask, type TaskScope } from '@cyrano/server-util'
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

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-task-life-'))
  const clock = { now: 1_000_000 }
  let db = await openTable(join(dir, 'db.sqlite'))
  const make = () => {
    const queue = new TaskQueue({ table: db.table, logDir: join(dir, 'logs'), clock: () => clock.now })
    queue.init()
    return queue
  }
  const env = {
    clock,
    queue: make(),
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

/** 每一步都交给测试控制：拿到上下文，由测试决定何时完成或失败。 */
function controlled(type = 'probe') {
  const current = new Map<string, { context: TaskStepContext<unknown>; resolve(): void; reject(error: unknown): void }>()
  return {
    current,
    definition: {
      type,
      run(context: TaskStepContext<unknown>) {
        return new Promise<void>((resolve, reject) => {
          current.set(`${context.task.id}:${context.step}`, { context, resolve, reject })
          context.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
    },
    async step(task: number, step: string) {
      await waitFor(() => current.has(`${task}:${step}`), `${task}:${step} 没有开始`)
      return current.get(`${task}:${step}`)!
    },
  }
}

describe('计数', () => {
  it('按全部任务数：运行中、排队中、出错各几个，不受分页影响', async () => {
    const { queue } = await setup()
    const c = controlled()
    queue.define(c.definition, null)
    const steps = [{ id: 'a', name: 'A' }]
    const tasks = Array.from({ length: 60 }, (_, index) => queue.enqueue({ type: 'probe', target: { type: 't', id: index }, steps }))
    const first = await c.step(tasks[0]!.id, 'a')
    expect(queue.summary()).toEqual({ running: 1, queued: 59, failed: 0 })
    first.reject(new Error('坏了'))
    await c.step(tasks[1]!.id, 'a')
    queue.cancel(tasks[2]!.id)
    expect(queue.summary()).toEqual({ running: 1, queued: 57, failed: 1 })
    // 列表一页 50 个，计数照样是全部的。
    expect(queue.list({ page: 1, size: 50 }).items).toHaveLength(50)
  })
})

describe('任务记下的信息', () => {
  it('note 存库、同名覆盖；inspect 返回参数和记下的信息；重试、重启后都还在', async () => {
    const env = await setup()
    const c = controlled()
    env.queue.define(c.definition, null)
    const task = env.queue.enqueue({ type: 'probe', target: { type: 't', id: 1 }, steps: [{ id: 'a', name: 'A' }], payload: { lines: [1, 2] } })
    const run = await c.step(task.id, 'a')
    run.context.note('done', [1])
    run.context.note('done', [1, 2])
    run.context.note('tmp', 'x')
    run.context.note('tmp', undefined)
    expect(run.context.notes()).toEqual({ done: [1, 2] })
    run.reject(new Error('坏了'))
    await waitFor(() => env.queue.get(task.id)!.status === 'failed')
    expect(env.queue.inspect(task.id)).toMatchObject({ payload: { lines: [1, 2] }, notes: { done: [1, 2] }, task: { status: 'failed' } })

    env.queue.retry(task.id)
    const again = await c.step(task.id, 'a')
    expect(again.context.notes()).toEqual({ done: [1, 2] })
    again.reject(new Error('又坏了'))
    await waitFor(() => env.queue.get(task.id)!.status === 'failed')

    const restarted = await env.restart()
    expect(restarted.inspect(task.id)!.notes).toEqual({ done: [1, 2] })
    expect(restarted.inspect(9999)).toBeUndefined()
  })

  it('inspect 给的是副本，改了不影响队列', async () => {
    const { queue } = await setup()
    queue.define(controlled().definition, null)
    const task = queue.enqueue({ type: 'probe', target: { type: 't', id: 1 }, steps: [{ id: 'a', name: 'A' }], payload: { lines: [1] } })
    const seen = queue.inspect<{ lines: number[] }>(task.id)!
    seen.payload.lines.push(2)
    expect(queue.inspect<{ lines: number[] }>(task.id)!.payload.lines).toEqual([1])
  })

  it('latestOf：所属资源是它的任务里最近发起的一个，不论状态', async () => {
    const { queue } = await setup()
    queue.define(controlled().definition, null)
    const steps = [{ id: 'a', name: 'A' }]
    const first = queue.enqueue({ type: 'probe', target: { type: 'env', id: 1 }, steps })
    queue.cancel(first.id)
    const second = queue.enqueue({ type: 'probe', target: { type: 'env', id: 1 }, steps })
    queue.enqueue({ type: 'probe', target: { type: 'other', id: 1 }, steps })
    queue.cancel(second.id)
    expect(queue.latestOf({ type: 'env', id: 1 })).toMatchObject({ id: second.id, status: 'cancelled' })
    expect(queue.latestOf({ type: 'env', id: 2 })).toBeUndefined()
  })
})

describe('总进度和剩余时间', () => {
  it('总进度按步骤权重算；各步记下开跑和结束时间', async () => {
    const { queue } = await setup()
    const c = controlled()
    queue.define(c.definition, null)
    const task = queue.enqueue({
      type: 'probe',
      target: { type: 't', id: 1 },
      steps: [
        { id: 'a', name: '准备', weight: 0 },
        { id: 'b', name: '训练', weight: 9 },
        { id: 'c', name: '登记', weight: 1 },
      ],
    })
    expect(queue.get(task.id)).toMatchObject({ progress: 0, remaining: null })
    ;(await c.step(task.id, 'a')).resolve()
    const train = await c.step(task.id, 'b')
    train.context.progress(0.5)
    const running = queue.get(task.id)!
    expect(running.progress).toBeCloseTo(0.45)
    expect(running.steps[0]!.startedAt).not.toBeNull()
    expect(running.steps[0]!.finishedAt).not.toBeNull()
    expect(running.steps[1]).toMatchObject({ status: 'running', finishedAt: null })
    expect(running.steps[1]!.startedAt).not.toBeNull()
    expect(running.steps[2]).toMatchObject({ startedAt: null, finishedAt: null })
    // 对外的步骤里没有权重这一项。
    expect('weight' in running.steps[1]!).toBe(false)
    train.resolve()
    ;(await c.step(task.id, 'c')).resolve()
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(queue.get(task.id)).toMatchObject({ progress: 1, remaining: null })
  })

  it('剩余时间只用当前这一步这次开跑后的进度：重试前做完的步骤不算进速度', async () => {
    const env = await setup()
    const c = controlled()
    env.queue.define(c.definition, null)
    const task = env.queue.enqueue({
      type: 'probe',
      target: { type: 't', id: 1 },
      steps: [
        { id: 'a', name: '前一步', weight: 1 },
        { id: 'b', name: '后一步', weight: 1 },
      ],
    })
    // 第一步瞬间做完，第二步做到一半失败。
    ;(await c.step(task.id, 'a')).resolve()
    const before = await c.step(task.id, 'b')
    before.context.progress(0.6)
    before.reject(new Error('断了'))
    await waitFor(() => env.queue.get(task.id)!.status === 'failed')
    expect(env.queue.get(task.id)!.remaining).toBeNull()

    // 重试：从第二步做起，每秒 1%（从 0 开始，续上的进度不算）。
    env.queue.retry(task.id)
    const again = await c.step(task.id, 'b')
    expect(env.queue.get(task.id)!.steps[1]!.progress).toBeNull()
    for (let second = 0; second <= 40; second += 1) {
      env.clock.now += 1000
      again.context.progress(0.01 * second)
    }
    // 总进度含做完的第一步：(1 + 0.4) / 2。
    const task2 = env.queue.get(task.id)!
    expect(task2.progress).toBeCloseTo(0.7)
    // 剩 60% 要 60 秒。若把做完的第一步和总进度算进速度，会估成十几秒。
    expect(task2.remaining).toEqual({ low: 60, high: 60 })
    again.resolve()
  })

  it('只报条数的步骤照样能估；刚开始数据不够时不给', async () => {
    const env = await setup()
    const c = controlled()
    env.queue.define(c.definition, null)
    const task = env.queue.enqueue({ type: 'probe', target: { type: 't', id: 1 }, steps: [{ id: 'a', name: '逐句', weight: 1 }] })
    const run = await c.step(task.id, 'a')
    run.context.count(0, 100)
    env.clock.now += 5000
    run.context.count(5, 100)
    expect(env.queue.get(task.id)!.remaining).toBeNull()
    env.clock.now += 20_000
    run.context.count(25, 100)
    // 25 秒做了 25 句，还剩 75 句约 75 秒。
    expect(env.queue.get(task.id)).toMatchObject({ progress: 0.25, remaining: { low: 75, high: 75 } })
    run.resolve()
  })

  it('后面有步骤没写权重：不往后推，干脆不给', async () => {
    const env = await setup()
    const c = controlled()
    env.queue.define(c.definition, null)
    const task = env.queue.enqueue({
      type: 'probe',
      target: { type: 't', id: 1 },
      steps: [
        { id: 'a', name: '训练', weight: 5 },
        { id: 'b', name: '导出' },
      ],
    })
    const run = await c.step(task.id, 'a')
    for (let second = 0; second <= 40; second += 1) {
      env.clock.now += 1000
      run.context.progress(0.01 * second)
    }
    expect(env.queue.get(task.id)!.remaining).toBeNull()
    run.resolve()
  })
})

describe('当前任务', () => {
  it('一步里不论隔了多少层异步调用都认得这个任务：编号、取消信号、记信息、写日志；步骤外查不到', async () => {
    const { queue } = await setup()
    let seen: TaskScope | undefined
    let signal: AbortSignal | undefined
    queue.define(
      {
        type: 'scoped',
        async run(context: TaskStepContext<unknown>) {
          signal = context.signal
          // 隔一层定时器和一层 Promise，模拟计算端客户端、资源租约这类深处的调用。
          await new Promise((resolve) => setTimeout(resolve, 5))
          await Promise.resolve().then(() => {
            seen = currentTask()
            seen?.note('compute', { run: 'r1' })
            seen?.log('从深处写的一行')
          })
        },
      },
      null,
    )
    const task = queue.enqueue({ type: 'scoped', target: { type: 't', id: 1 }, steps: [{ id: 'a', name: 'A' }] })
    await waitFor(() => queue.get(task.id)!.status === 'succeeded')
    expect(seen?.id).toBe(task.id)
    expect(seen?.signal).toBe(signal)
    expect(queue.inspect(task.id)!.notes).toEqual({ compute: { run: 'r1' } })
    expect(queue.log(task.id).some((line) => line.endsWith('从深处写的一行'))).toBe(true)
    expect(currentTask()).toBeUndefined()
  })
})
