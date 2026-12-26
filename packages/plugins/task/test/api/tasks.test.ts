// 任务接口测试，对着 docs/api.md 第 2 节写：列表、单个、日志、取消、重试，
// 以及显卡互斥、重启之后、插件关闭时取消、环境未就绪、插件已关闭。
// 任务类型是只在测试里存在的探针；每一步在（替身）运行环境里跑一个真的 Python 脚本。
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Task } from '@cyrano/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { processesUnder, waitNoProcessesUnder } from '@cyrano/plugin-gsv/testing'
import { startHarness, step, type Harness } from './helpers'

let h: Harness
beforeEach(async () => {
  h = await startHarness()
})
afterEach(async () => {
  await h.close()
})

// 替身运行环境里，探针脚本外面包着守护外壳和替身 python，真正跑的是系统的 python3，只数它。
const probeRunning = () =>
  processesUnder(h.root).filter(
    (item) => /python3$/.test(item.cmdline.split(' ')[0]!) && item.cmdline.includes('probe_step.py'),
  )

describe('GET /api/tasks', () => {
  it('没有任务时是空的分页列表', async () => {
    const reply = await h.request('/api/tasks')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ items: [], page: 1, size: 20, total: 0 })
  })

  it('按新到旧列出，可按状态（逗号或重复写）和类型筛选，分页', async () => {
    const first = await h.enqueue([step('a', 5)])
    const second = await h.enqueue([step('a', 5)])
    const third = await h.enqueue([step('a', 5)])
    await h.waitTask(first.id, (task) => task.status === 'running')
    await h.send('POST', `/api/tasks/${second.id}/cancel`)

    const all = await h.request('/api/tasks')
    expect(all.body.total).toBe(3)
    expect(all.body.items.map((task: { id: number }) => task.id)).toEqual([third.id, second.id, first.id])

    const paged = await h.request('/api/tasks?page=2&size=2')
    expect(paged.body).toMatchObject({ page: 2, size: 2, total: 3 })
    expect(paged.body.items.map((task: { id: number }) => task.id)).toEqual([first.id])

    const active = await h.request('/api/tasks?status=queued,running')
    expect(active.body.items.map((task: { id: number }) => task.id)).toEqual([third.id, first.id])
    const repeated = await h.request('/api/tasks?status=queued&status=cancelled')
    expect(repeated.body.items.map((task: { id: number }) => task.id)).toEqual([third.id, second.id])

    expect((await h.request('/api/tasks?type=probe')).body.total).toBe(3)
    expect((await h.request('/api/tasks?type=training')).body.total).toBe(0)
  })

  it('分页参数不合法 400', async () => {
    for (const query of ['page=0', 'size=101', 'size=abc']) {
      const reply = await h.request(`/api/tasks?${query}`)
      expect(reply.status, query).toBe(400)
      expect(reply.body.code).toBe('invalid_pagination')
    }
  })

  it('状态不认识 400', async () => {
    const reply = await h.request('/api/tasks?status=done')
    expect(reply.status).toBe(400)
    expect(reply.body.code).toBe('invalid_request')
  })
})

describe('GET /api/tasks/summary', () => {
  it('运行中、排队中、出错各几个，按全部任务数；不会被当成任务编号', async () => {
    expect((await h.request('/api/tasks/summary')).body).toEqual({ running: 0, queued: 0, failed: 0 })
    const first = await h.enqueue([step('a', 5)])
    await h.enqueue([step('a', 5)])
    const third = await h.enqueue([step('a', 5)])
    await h.waitTask(first.id, (task) => task.status === 'running')
    await h.send('POST', `/api/tasks/${third.id}/cancel`)
    const reply = await h.request('/api/tasks/summary')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ running: 1, queued: 1, failed: 0 })
  })
})

describe('GET /api/tasks/{id}', () => {
  it('返回完整的任务对象：类型、状态、步骤与进度、所属资源', async () => {
    const created = await h.enqueue([step('a', 1.5), step('b', 0.2)], { target: { type: 'training', id: 9 } })
    expect(created).toMatchObject({
      type: 'probe',
      status: 'queued',
      position: 0,
      error: null,
      target: { type: 'training', id: 9 },
      steps: [
        { id: 'a', name: '步骤 a', status: 'pending', progress: null },
        { id: 'b', name: '步骤 b', status: 'pending', progress: null },
      ],
    })
    const running = await h.waitTask(created.id, (task) => (task.steps[0]?.progress ?? 0) > 0)
    expect(running).toMatchObject({ status: 'running', position: null })
    expect(running.steps[0]!.status).toBe('running')
    expect(running.steps[0]!.progress).toBeLessThanOrEqual(1)

    const done = await h.waitTask(created.id, (task) => task.status === 'succeeded')
    expect(done.steps).toMatchObject([
      { status: 'done', progress: 1 },
      { status: 'done', progress: 1 },
    ])
    expect(done.startedAt).not.toBeNull()
    expect(done.finishedAt).not.toBeNull()
    // 总进度和剩余时间由后端给出：成功为 1，不在运行就没有剩余时间；各步记下起止时间。
    expect(done).toMatchObject({ progress: 1, remaining: null })
    expect(done.steps.every((item) => item.startedAt !== null && item.finishedAt !== null)).toBe(true)
  })

  it('不存在 404，编号写法不对也是 404', async () => {
    for (const id of ['999', 'abc', '0']) {
      const reply = await h.request(`/api/tasks/${id}`)
      expect(reply.status, id).toBe(404)
      expect(reply.body.code).toBe('task_not_found')
    }
  })
})

describe('GET /api/tasks/{id}/log', () => {
  it('返回运行日志：脚本的输出和步骤的起止', async () => {
    const task = await h.enqueue([step('a', 0.2)])
    await h.waitTask(task.id, (current) => current.status === 'succeeded')
    const reply = await h.request(`/api/tasks/${task.id}/log`)
    expect(reply.status).toBe(200)
    const text = reply.body.lines.join('\n')
    expect(text).toContain('probe start')
    expect(text).toContain('probe done')
    expect(text).toContain('步骤 a')
  })

  it('不存在 404', async () => {
    const reply = await h.request('/api/tasks/999/log')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('task_not_found')
  })
})

describe('显卡互斥', () => {
  it('一次只跑一个，排队的位置随前面的任务结束而前移', async () => {
    const first = await h.enqueue([step('a', 0.6)])
    const second = await h.enqueue([step('a', 0.3)])
    const third = await h.enqueue([step('a', 0.3)])
    await h.waitTask(first.id, (task) => task.status === 'running')
    expect(await h.task(second.id)).toMatchObject({ status: 'queued', position: 1 })
    expect(await h.task(third.id)).toMatchObject({ status: 'queued', position: 2 })
    // 状态先变成运行中，脚本进程随后才起来。
    await waitFor(() => probeRunning().length === 1)

    await h.waitTask(second.id, (task) => task.status === 'running')
    expect(await h.task(third.id)).toMatchObject({ status: 'queued', position: 1 })
    await h.waitTask(third.id, (task) => task.status === 'succeeded')
    expect(h.probe.maxRunning).toBe(1)
    expect(h.probe.runs).toEqual([`${first.id}:a`, `${second.id}:a`, `${third.id}:a`])
  })
})

describe('POST /api/tasks/{id}/cancel', () => {
  it('排队中的直接移出队列，从没执行过', async () => {
    const first = await h.enqueue([step('a', 0.5)])
    const second = await h.enqueue([step('a', 0.2)])
    const third = await h.enqueue([step('a', 0.2)])
    await h.waitTask(first.id, (task) => task.status === 'running')
    const reply = await h.send('POST', `/api/tasks/${second.id}/cancel`)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ id: second.id, status: 'cancelled', position: null })
    expect((await h.task(third.id)).position).toBe(1)
    await h.waitTask(third.id, (task) => task.status === 'succeeded')
    expect(h.probe.runs).not.toContain(`${second.id}:a`)
  })

  it('运行中的终止进程；进程退出后才轮到下一个', async () => {
    const first = await h.enqueue([step('a', 30)])
    const second = await h.enqueue([step('a', 0.2)])
    await h.waitTask(first.id, (task) => task.status === 'running')
    await waitFor(() => probeRunning().length === 1)

    const reply = await h.send('POST', `/api/tasks/${first.id}/cancel`)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ status: 'cancelled', steps: [{ status: 'pending' }] })
    await h.waitTask(second.id, (task) => task.status === 'succeeded')
    expect(h.probe.maxRunning).toBe(1)
    await waitNoProcessesUnder(h.root)
  })

  it('已结束的任务 409 task_not_cancellable', async () => {
    const task = await h.enqueue([step('a', 0.1)])
    await h.waitTask(task.id, (current) => current.status === 'succeeded')
    const reply = await h.send('POST', `/api/tasks/${task.id}/cancel`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('task_not_cancellable')
  })

  it('不存在 404', async () => {
    const reply = await h.send('POST', '/api/tasks/999/cancel')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('task_not_found')
  })
})

describe('POST /api/tasks/{id}/retry', () => {
  it('重试失败的任务：返回 202，从未完成的步骤继续，已完成的不重做', async () => {
    const task = await h.enqueue([step('a', 0.1), step('b', 0.1, { fail: 'once' }), step('c', 0.1)])
    const failed = await h.waitTask(task.id, (current) => current.status === 'failed')
    expect(failed.steps.map((item) => item.status)).toEqual(['done', 'failed', 'pending'])
    expect(failed.error).toMatchObject({ code: 'gsv_script_failed' })

    const reply = await h.send('POST', `/api/tasks/${task.id}/retry`)
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({ status: 'queued', error: null })
    expect(reply.body.steps.map((item: { status: string }) => item.status)).toEqual(['done', 'pending', 'pending'])
    await h.waitTask(task.id, (current) => current.status === 'succeeded')
    expect(h.probe.runs).toEqual([`${task.id}:a`, `${task.id}:b`, `${task.id}:b`, `${task.id}:c`])
  })

  it('重试已取消的任务', async () => {
    const task = await h.enqueue([step('a', 0.1), step('b', 30)])
    await h.waitTask(task.id, (current) => current.steps[1]?.status === 'running')
    await h.send('POST', `/api/tasks/${task.id}/cancel`)
    const reply = await h.send('POST', `/api/tasks/${task.id}/retry`)
    expect(reply.status).toBe(202)
    // 第二步还要跑很久，看到它重新开始就够了。
    await h.waitTask(task.id, (current) => current.status === 'running' && current.steps[1]?.status === 'running')
    expect(h.probe.runs).toEqual([`${task.id}:a`, `${task.id}:b`, `${task.id}:b`])
    await h.send('POST', `/api/tasks/${task.id}/cancel`)
  })

  it('排队中、运行中、已成功的任务 409 task_not_retryable', async () => {
    const running = await h.enqueue([step('a', 0.5)])
    const queued = await h.enqueue([step('a', 0.1)])
    await h.waitTask(running.id, (task) => task.status === 'running')
    for (const id of [running.id, queued.id]) {
      const reply = await h.send('POST', `/api/tasks/${id}/retry`)
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('task_not_retryable')
    }
    await h.waitTask(queued.id, (task) => task.status === 'succeeded')
    const reply = await h.send('POST', `/api/tasks/${queued.id}/retry`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('task_not_retryable')
  })

  it('任务类型所属的插件关着时 409 task_type_unavailable', async () => {
    const task = await h.enqueue([step('a', 0.1, { fail: 'always' })])
    await h.waitTask(task.id, (current) => current.status === 'failed')
    await h.send('PATCH', '/api/plugins/task-probe', { enabled: false })
    const reply = await h.send('POST', `/api/tasks/${task.id}/retry`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('task_type_unavailable')
  })

  it('不存在 404', async () => {
    const reply = await h.send('POST', '/api/tasks/999/retry')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('task_not_found')
  })
})

describe('插件关闭时它的任务被取消', () => {
  it('关掉任务类型所属的插件：排队中和运行中的都取消，进程不留', async () => {
    const running = await h.enqueue([step('a', 30)])
    const queued = await h.enqueue([step('a', 0.1)])
    await h.waitTask(running.id, (task) => task.status === 'running')
    await waitFor(() => probeRunning().length === 1)

    const reply = await h.send('PATCH', '/api/plugins/task-probe', { enabled: false })
    expect(reply.status).toBe(200)
    expect(await h.task(running.id)).toMatchObject({ status: 'cancelled' })
    expect(await h.task(queued.id)).toMatchObject({ status: 'cancelled' })
    await waitNoProcessesUnder(h.root)
    const log = (await h.request(`/api/tasks/${running.id}/log`)).body.lines.join('\n')
    expect(log).toContain('task-probe')

    // 重新打开后，被取消的任务可以重试。
    await h.send('PATCH', '/api/plugins/task-probe', { enabled: true })
    expect((await h.send('POST', `/api/tasks/${queued.id}/retry`)).status).toBe(202)
    await h.waitTask(queued.id, (task) => task.status === 'succeeded')
  })

  it('关掉计算端，依赖它的探针连带停下，任务一样被取消', async () => {
    const running = await h.enqueue([step('a', 30)])
    await h.waitTask(running.id, (task) => task.status === 'running')
    await h.send('PATCH', '/api/plugins/compute', { enabled: false })
    expect(await h.task(running.id)).toMatchObject({ status: 'cancelled' })
    await waitNoProcessesUnder(h.root)
  })

  it('关掉任务队列本身：接口返回 409 plugin_disabled，任务都被取消；开回来后记录还在', async () => {
    const running = await h.enqueue([step('a', 30)])
    await h.waitTask(running.id, (task) => task.status === 'running')
    await h.send('PATCH', '/api/plugins/task', { enabled: false })
    const reply = await h.request('/api/tasks')
    expect(reply.status).toBe(409)
    expect(reply.body).toMatchObject({ code: 'plugin_disabled', details: { plugin: 'task' } })
    await waitNoProcessesUnder(h.root)

    await h.send('PATCH', '/api/plugins/task', { enabled: true })
    expect(await h.task(running.id)).toMatchObject({ status: 'cancelled' })
  })
})

describe('任务的归属 belongsTo', () => {
  it('发起时写明归属的角色或配音工程，单个、列表里都带着；没写明的为 null', async () => {
    const owned = await h.enqueue([step('a', 5)], { belongsTo: { type: 'character', id: 7 } })
    const free = await h.enqueue([step('a', 5)])
    expect(owned.belongsTo).toEqual({ type: 'character', id: 7 })
    expect(free.belongsTo).toBeNull()
    expect((await h.task(owned.id)).belongsTo).toEqual({ type: 'character', id: 7 })
    const list = await h.request('/api/tasks')
    const byId = Object.fromEntries(list.body.items.map((task: Task) => [task.id, task.belongsTo]))
    expect(byId).toEqual({ [owned.id]: { type: 'character', id: 7 }, [free.id]: null })
    await h.send('POST', `/api/tasks/${free.id}/cancel`)
    await h.send('POST', `/api/tasks/${owned.id}/cancel`)
  })

  it('重启后归属还在；老库（没有归属列）升级后旧任务的归属为 null', async () => {
    const owned = await h.enqueue([step('a', 0.1)], { belongsTo: { type: 'dubbing', id: 3 } })
    await h.waitTask(owned.id, (task) => task.status === 'succeeded')
    await h.restart()
    expect((await h.task(owned.id)).belongsTo).toEqual({ type: 'dubbing', id: 3 })

    // 造一份老库：去掉归属列和升级记录，再重启。
    await h.restart(() => {
      const db = new DatabaseSync(join(h.root, 'data', 'cyrano.sqlite'))
      db.exec('ALTER TABLE task_tasks DROP COLUMN belongs_type')
      db.exec('ALTER TABLE task_tasks DROP COLUMN belongs_id')
      db.exec("DELETE FROM _schema_versions WHERE owner = 'task'")
      db.close()
    })
    expect((await h.task(owned.id)).belongsTo).toBeNull()
  })
})

describe('重启之后', () => {
  it('排队中的保留并继续排；正在运行的标为失败，错误码 interrupted；重试从没做完的那步接着做', async () => {
    const running = await h.enqueue([step('a', 0.1), step('b', 30)])
    const queued = await h.enqueue([step('a', 0.1)])
    await h.waitTask(running.id, (task) => task.steps[1]?.status === 'running')

    await h.restart()
    const interrupted = await h.task(running.id)
    expect(interrupted).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
      steps: [{ status: 'done' }, { status: 'failed' }],
    })
    // 排队中的在重启后接着跑。
    await h.waitTask(queued.id, (task) => task.status === 'succeeded')

    // 中断的可以重试，已完成的第一步不再做（重启后探针的记录是新的）。
    await h.send('POST', `/api/tasks/${running.id}/retry`)
    await h.waitTask(running.id, (task) => task.steps[1]?.status === 'running')
    expect(h.probe.runs).toEqual([`${queued.id}:a`, `${running.id}:b`])
    await h.send('POST', `/api/tasks/${running.id}/cancel`)
  })
})

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
