// 任务接口，对应 docs/api.md 第 2 节。这里只管请求的解析和响应的形状，规则在 TaskQueue。
import type { Context } from 'cordis'
import { ErrorCodes, taskStatuses, type TaskStatus } from '@cyrano/shared'
import { AppError, json, parsePagination } from '@cyrano/server-util'
import type { TaskQueue } from './queue'

// 编号不合法和任务不存在，对调用方是一回事，都按 404。
function taskId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw AppError.notFound('任务不存在', ErrorCodes.taskNotFound)
  return id
}

// 状态可以写多个，逗号隔开或重复写参数都行，之间是“或”。
function parseStatus(query: URLSearchParams): TaskStatus[] | undefined {
  const values = query.getAll('status').flatMap((raw) => raw.split(',')).map((value) => value.trim()).filter(Boolean)
  if (!values.length) return undefined
  for (const value of values) {
    if (!taskStatuses.includes(value as TaskStatus)) {
      throw AppError.badRequest(`status 只能是 ${taskStatuses.join('、')}`)
    }
  }
  return values as TaskStatus[]
}

export function registerRoutes(ctx: Context, queue: TaskQueue): void {
  ctx.server.get('/api/tasks', async (req, res) => {
    const { page, size } = parsePagination(req.query)
    const type = req.query.get('type')?.trim() || undefined
    json(res, 200, queue.list({ page, size, status: parseStatus(req.query), type }))
  })

  // 顶栏的“运行中 N · 排队 M”：按全部任务数，不受列表分页影响。写在 /:id 之前，免得被当成编号。
  ctx.server.get('/api/tasks/summary', async (_req, res) => {
    json(res, 200, queue.summary())
  })

  ctx.server.get('/api/tasks/:id', async (req, res) => {
    const id = taskId(req)
    const task = queue.get(id)
    if (!task) throw AppError.notFound(`任务 ${id} 不存在`, ErrorCodes.taskNotFound)
    json(res, 200, task)
  })

  ctx.server.get('/api/tasks/:id/log', async (req, res) => {
    json(res, 200, { lines: queue.log(taskId(req)) })
  })

  ctx.server.post('/api/tasks/:id/cancel', async (req, res) => {
    json(res, 200, queue.cancel(taskId(req)))
  })

  // 重试只是重新排进队列，还没做完，所以是 202。
  ctx.server.post('/api/tasks/:id/retry', async (req, res) => {
    json(res, 202, queue.retry(taskId(req)))
  })
}
