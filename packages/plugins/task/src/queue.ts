// 任务队列本体：排队、一次只跑一个（显卡互斥）、取消、重试、持久化、重启后的恢复。
// 不认识 Cordis 和 HTTP，插件和接口都只是它的外壳，所以能单独测。
//
// 状态以内存为准、同步写进数据库：读任务（列表、轮询）不碰数据库，
// 每次状态或步骤变化都落库，重启时从库里读回来。
// 总进度、剩余时间、各状态的计数也在这里算好给出，前端不再自己算。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ErrorCodes,
  isTaskActive,
  type EnqueueTaskInput,
  type ErrorBody,
  type Paginated,
  type TableHandle,
  type Task,
  type TaskInspection,
  type TaskResource,
  type TaskStatus,
  type TaskStep,
  type TaskStepContext,
  type TaskSummary,
  type TaskTypeDefinition,
} from '@cyrano/shared'
import { AppError, runInTask } from '@cyrano/server-util'
import { overallProgress, ProgressTrack, stepFraction } from './estimate'

export const taskSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  owner TEXT,
  status TEXT NOT NULL,
  seq INTEGER NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  belongs_type TEXT,
  belongs_id INTEGER,
  uses TEXT NOT NULL,
  steps TEXT NOT NULL,
  payload TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  notes TEXT NOT NULL DEFAULT '{}'`

export type TaskRow = {
  id: number
  type: string
  owner: string | null
  status: TaskStatus
  seq: number
  target_type: string
  target_id: number
  belongs_type: string | null
  belongs_id: number | null
  uses: string
  steps: string
  payload: string
  error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  /** 任务记下的信息（JSON 对象），见 TaskStepContext 的 note。 */
  notes: string
}

/** 存下的一步：比对外的多了发起时写的权重（没写为 null）。 */
type StoredStep = TaskStep & { weight: number | null }

/** 内存里的一条任务，比对外的多了排队序号、占用的资源、参数和所属插件。 */
interface Entry {
  id: number
  type: string
  owner: string | null
  status: TaskStatus
  /** 排队顺序。重试时取新的序号，排到队尾。 */
  seq: number
  target: TaskResource
  belongsTo: TaskResource | null
  uses: TaskResource[]
  steps: StoredStep[]
  payload: unknown
  notes: Record<string, unknown>
  error: ErrorBody | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  /** 正在做的那一步这次开跑后的进度记录，只在内存里，用来估剩余时间。 */
  track: ProgressTrack | null
}

interface Registration {
  definition: TaskTypeDefinition<any>
  owner: () => string | null
}

/** 任务类型所属的插件名。可以给函数：登记发生在插件启动途中，那时还不一定认得出它是谁。 */
export type TaskOwner = string | null | (() => string | null)

/** 中止运行中任务的原因。 */
type AbortReason = 'cancel' | 'unregistered' | 'shutdown'

interface Running {
  entry: Entry
  controller: AbortController
  done: Promise<void>
}

export interface TaskQueueOptions {
  table: TableHandle<TaskRow>
  /** 每个任务一个日志文件。 */
  logDir: string
  /** 任务结束（成功、失败、取消）时调用。 */
  onSettled?: (task: Task) => void
  warn?: (message: string, error?: unknown) => void
  /** 现在的毫秒数，估剩余时间用；测试里换成假的时钟。 */
  clock?: () => number
}

export interface TaskListQuery {
  page: number
  size: number
  /** 多个状态之间是“或”。 */
  status?: TaskStatus[]
  type?: string
}

const now = () => new Date().toISOString()
const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0)

function notFound(id: number): AppError {
  return AppError.notFound(`任务 ${id} 不存在`, ErrorCodes.taskNotFound)
}

// 步骤里抛出的错误统一成接口的错误形状：业务错误原样，其余算任务失败，信息保留供排查。
function toErrorBody(error: unknown): ErrorBody {
  if (error instanceof AppError) return error.toBody()
  const message = error instanceof Error ? error.message : String(error)
  return { code: ErrorCodes.taskFailed, message: `任务出错：${message}`, details: {} }
}

export class TaskQueue {
  private readonly entries = new Map<number, Entry>()
  private readonly types = new Map<string, Registration>()
  private running: Running | null = null
  private closed = false
  private nextSeq = 1
  private readonly clock: () => number

  constructor(private readonly options: TaskQueueOptions) {
    this.clock = options.clock ?? Date.now
  }

  // 启动：从库里读回所有任务。上次没跑完的标为中断，正在做的那步记为失败，由用户决定是否重试。
  init(): void {
    mkdirSync(this.options.logDir, { recursive: true })
    const rows = this.options.table.list({ limit: Number.MAX_SAFE_INTEGER, offset: 0 })
    for (const row of rows) {
      const entry = this.fromRow(row)
      this.entries.set(entry.id, entry)
      this.nextSeq = Math.max(this.nextSeq, entry.seq + 1)
      if (entry.status !== 'running') continue
      entry.status = 'failed'
      entry.finishedAt = now()
      entry.error = {
        code: ErrorCodes.interrupted,
        message: '后端重启，任务被中断，可以重试',
        details: {},
      }
      for (const step of entry.steps) {
        if (step.status !== 'running') continue
        step.status = 'failed'
        step.finishedAt = entry.finishedAt
      }
      this.save(entry)
      this.log(entry, '后端重启，任务被中断')
    }
  }

  // ---- 任务类型 ----

  /**
   * 登记任务类型，返回撤销的办法。
   * 撤销时这种类型运行中的任务被中止并记为中断（正常关插件时已先按插件取消过，这里只兜底）；
   * 排队中的留着，类型重新登记后接着跑。
   */
  define(definition: TaskTypeDefinition<any>, owner: TaskOwner): () => void {
    const registration: Registration = {
      definition,
      owner: typeof owner === 'function' ? owner : () => owner,
    }
    this.types.set(definition.type, registration)
    this.schedule()
    return () => {
      if (this.types.get(definition.type) !== registration) return
      this.types.delete(definition.type)
      if (this.running && this.running.entry.type === definition.type) this.abortRunning('unregistered')
    }
  }

  // ---- 发起与查询 ----

  enqueue(input: EnqueueTaskInput<unknown>): Task {
    const registration = this.types.get(input.type)
    if (!registration) throw new Error(`任务类型没有登记：${input.type}`)
    if (!input.steps.length) throw new Error('任务至少要有一步')
    const createdAt = now()
    const steps: StoredStep[] = input.steps.map((step) => ({
      id: step.id,
      name: step.name,
      status: 'pending',
      progress: null,
      completed: null,
      total: null,
      startedAt: null,
      finishedAt: null,
      weight: typeof step.weight === 'number' && Number.isFinite(step.weight) ? Math.max(0, step.weight) : null,
    }))
    const seq = this.nextSeq++
    const row = this.options.table.insert({
      type: input.type,
      owner: registration.owner(),
      status: 'queued',
      seq,
      target_type: input.target.type,
      target_id: input.target.id,
      belongs_type: input.belongsTo?.type ?? null,
      belongs_id: input.belongsTo?.id ?? null,
      uses: JSON.stringify(input.uses ?? []),
      steps: JSON.stringify(steps),
      payload: JSON.stringify(input.payload ?? null),
      error: null,
      created_at: createdAt,
      started_at: null,
      finished_at: null,
      notes: '{}',
    })
    const entry = this.fromRow(row)
    this.entries.set(entry.id, entry)
    this.log(entry, `发起任务：${steps.map((step) => step.name).join(' → ')}`)
    const task = this.view(entry)
    this.schedule()
    return task
  }

  get(id: number): Task | undefined {
    const entry = this.entries.get(id)
    return entry ? this.view(entry) : undefined
  }

  /** 任务连同参数和记下的信息（都是副本）。 */
  inspect<P = unknown>(id: number): TaskInspection<P> | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    return {
      task: this.view(entry),
      payload: structuredClone(entry.payload) as P,
      notes: structuredClone(entry.notes),
    }
  }

  /** 运行中、排队中、出错的任务各有几个，按全部任务数。 */
  summary(): TaskSummary {
    const counts: TaskSummary = { running: 0, queued: 0, failed: 0 }
    for (const entry of this.entries.values()) {
      if (entry.status === 'running') counts.running += 1
      else if (entry.status === 'queued') counts.queued += 1
      else if (entry.status === 'failed') counts.failed += 1
    }
    return counts
  }

  /** 按新到旧排列。 */
  list(query: TaskListQuery): Paginated<Task> {
    const matched = [...this.entries.values()]
      .filter((entry) => !query.status?.length || query.status.includes(entry.status))
      .filter((entry) => !query.type || entry.type === query.type)
      .sort((a, b) => b.id - a.id)
    const start = (query.page - 1) * query.size
    return {
      items: matched.slice(start, start + query.size).map((entry) => this.view(entry)),
      page: query.page,
      size: query.size,
      total: matched.length,
    }
  }

  log(id: number): string[]
  log(entry: Entry, line: string): void
  log(target: number | Entry, line?: string): string[] | void {
    if (typeof target === 'number') {
      if (!this.entries.has(target)) throw notFound(target)
      const file = this.logFile(target)
      if (!existsSync(file)) return []
      return readFileSync(file, 'utf8').split('\n').filter(Boolean)
    }
    try {
      for (const part of String(line).split(/\r?\n/)) {
        appendFileSync(this.logFile(target.id), `[${now()}] ${part}\n`)
      }
    } catch (error) {
      this.options.warn?.(`写任务 ${target.id} 的日志失败`, error)
    }
  }

  /** 所属资源是它的任务里编号最大（最近发起）的一个。 */
  latestOf(resource: TaskResource): Task | undefined {
    let latest: Entry | undefined
    for (const entry of this.entries.values()) {
      if (entry.target.type !== resource.type || entry.target.id !== resource.id) continue
      if (!latest || entry.id > latest.id) latest = entry
    }
    return latest ? this.view(latest) : undefined
  }

  /** 排队中或运行中、所属资源或用到的资源里有它的任务，按编号从小到大。 */
  usersOf(resource: TaskResource): Task[] {
    const same = (other: TaskResource) => other.type === resource.type && other.id === resource.id
    return [...this.entries.values()]
      .filter((entry) => isTaskActive(entry.status))
      .filter((entry) => same(entry.target) || entry.uses.some(same))
      .sort((a, b) => a.id - b.id)
      .map((entry) => this.view(entry))
  }

  // ---- 取消与重试 ----

  // 排队中的直接移出队列；运行中的立即记为取消并中止执行，
  // 但要等它真正停下（子进程整组退出）才轮到下一个，保证显卡上同时只有一个任务。
  cancel(id: number): Task {
    const entry = this.entries.get(id)
    if (!entry) throw notFound(id)
    if (!isTaskActive(entry.status)) {
      throw AppError.conflict('任务已经结束，不能取消', ErrorCodes.taskNotCancellable, { status: entry.status })
    }
    if (this.running?.entry === entry) {
      this.abortRunning('cancel')
    } else {
      this.finish(entry, 'cancelled', null)
      this.log(entry, '已取消')
    }
    return this.view(entry)
  }

  /** 重试失败或已取消的任务：排到队尾，已完成的步骤保留，其余从头做。 */
  retry(id: number): Task {
    const entry = this.entries.get(id)
    if (!entry) throw notFound(id)
    if (entry.status !== 'failed' && entry.status !== 'cancelled') {
      throw AppError.conflict('只能重试失败或已取消的任务', ErrorCodes.taskNotRetryable, { status: entry.status })
    }
    if (!this.types.has(entry.type)) {
      throw AppError.conflict(
        '这类任务所属的插件没有启用，暂时不能重试',
        ErrorCodes.taskTypeUnavailable,
        { type: entry.type, plugin: entry.owner },
      )
    }
    entry.status = 'queued'
    entry.seq = this.nextSeq++
    entry.error = null
    entry.startedAt = null
    entry.finishedAt = null
    for (const step of entry.steps) {
      if (step.status === 'done') continue
      step.status = 'pending'
      step.progress = null
      step.completed = null
      step.total = null
      step.startedAt = null
      step.finishedAt = null
    }
    this.save(entry)
    this.log(entry, '重试')
    const task = this.view(entry)
    this.schedule()
    return task
  }

  /** 把失败或已取消的任务里一个没做完的步骤去掉；之后重试，它不再出现。 */
  dropStep(id: number, stepId: string): Task {
    const entry = this.entries.get(id)
    if (!entry) throw notFound(id)
    if (entry.status !== 'failed' && entry.status !== 'cancelled') {
      throw AppError.conflict('只能处理失败或已取消的任务', ErrorCodes.taskNotRetryable, { status: entry.status })
    }
    const index = entry.steps.findIndex((step) => step.id === stepId)
    if (index < 0) throw new Error(`任务 ${id} 里没有步骤 ${stepId}`)
    if (entry.steps[index]!.status === 'done') throw new Error(`任务 ${id} 的步骤 ${stepId} 已经完成，不能去掉`)
    if (entry.steps.length === 1) throw new Error(`任务 ${id} 只剩这一步，不能去掉`)
    const [removed] = entry.steps.splice(index, 1)
    this.save(entry)
    this.log(entry, `去掉步骤：${removed!.name}`)
    return this.view(entry)
  }

  /** 插件关闭时调用：取消它的任务类型排队中和运行中的任务。 */
  cancelOwnedBy(owner: string): void {
    for (const entry of this.entries.values()) {
      if (entry.owner !== owner || !isTaskActive(entry.status)) continue
      if (this.running?.entry === entry) this.abortRunning('cancel', `插件 ${owner} 已关闭，任务取消`)
      else {
        this.finish(entry, 'cancelled', null)
        this.log(entry, `插件 ${owner} 已关闭，任务取消`)
      }
    }
  }

  /**
   * 关闭队列（宿主退出或任务队列插件关闭）：中止运行中的任务并等它停下。
   * 库里的状态不改：排队中的重启后接着排，运行中的重启时记为中断。
   */
  async close(): Promise<void> {
    this.closed = true
    const running = this.running
    if (!running) return
    this.abortRunning('shutdown')
    await running.done
  }

  // ---- 调度与执行 ----

  // 空闲时取排队最早、且类型已登记的任务来跑。类型没登记（所属插件还没起来）的先跳过。
  private schedule(): void {
    if (this.closed || this.running) return
    const next = [...this.entries.values()]
      .filter((entry) => entry.status === 'queued' && this.types.has(entry.type))
      .sort((a, b) => a.seq - b.seq)[0]
    if (!next) return
    const registration = this.types.get(next.type)!
    const controller = new AbortController()
    next.status = 'running'
    next.startedAt = now()
    this.save(next)
    const running: Running = { entry: next, controller, done: Promise.resolve() }
    this.running = running
    running.done = this.execute(next, registration.definition, controller.signal)
      .catch((error) => this.options.warn?.(`任务 ${next.id} 执行时出错`, error))
      .finally(() => {
        this.running = null
        // 放到下一轮再调度，让刚结束的任务的通知先发出去。
        setImmediate(() => this.schedule())
      })
  }

  // 依次执行没完成的步骤。中止后什么都不改：中止的一方（取消、撤销登记、关闭）已经改好了状态。
  private async execute(entry: Entry, definition: TaskTypeDefinition<any>, signal: AbortSignal): Promise<void> {
    for (const step of entry.steps) {
      if (step.status === 'done') continue
      if (signal.aborted) return
      step.status = 'running'
      step.progress = null
      step.completed = null
      step.total = null
      step.startedAt = now()
      step.finishedAt = null
      const track = new ProgressTrack()
      entry.track = track
      this.save(entry)
      this.log(entry, `开始：${step.name}`)
      try {
        const context: TaskStepContext<any> = {
          task: this.view(entry),
          step: step.id,
          payload: entry.payload,
          signal,
          progress: (fraction) => {
            if (signal.aborted || step.status !== 'running') return
            step.progress = clamp(fraction)
            track.record(step.progress, this.clock())
          },
          count: (completed, total) => {
            if (signal.aborted || step.status !== 'running') return
            const all = Math.max(0, Math.floor(total))
            step.total = all
            step.completed = Math.min(all, Math.max(0, Math.floor(completed)))
            // 只报条数的步骤用条数估剩余时间；报了进度的以进度为准。
            if (step.progress === null) {
              const fraction = stepFraction(step)
              if (fraction !== null) track.record(fraction, this.clock())
            }
          },
          log: (line) => this.log(entry, line),
          // 中止之后也记：例如取消时刚合成好的句子已经存下了，要记成做完。
          note: (key, value) => {
            if (value === undefined) delete entry.notes[key]
            else entry.notes[key] = JSON.parse(JSON.stringify(value))
            this.save(entry)
          },
          notes: () => structuredClone(entry.notes),
        }
        const scope = {
          id: entry.id,
          signal,
          note: (key: string, value: unknown) => context.note(key, value),
          notes: () => context.notes(),
          log: (line: string) => this.log(entry, line),
        }
        // 这一步里调用到的一切（计算端、资源租约）都经 currentTask() 认得这个任务。
        await runInTask(scope, () => definition.run(context))
      } catch (error) {
        entry.track = null
        if (signal.aborted) return
        step.status = 'failed'
        step.finishedAt = now()
        const body = toErrorBody(error)
        this.log(entry, `失败：${step.name}：${body.message}`)
        this.finish(entry, 'failed', body)
        return
      }
      entry.track = null
      if (signal.aborted) return
      step.status = 'done'
      step.progress = 1
      step.finishedAt = now()
      this.save(entry)
      this.log(entry, `完成：${step.name}`)
    }
    if (signal.aborted) return
    this.log(entry, '任务成功')
    this.finish(entry, 'succeeded', null)
  }

  private abortRunning(reason: AbortReason, message?: string): void {
    const running = this.running
    if (!running || running.controller.signal.aborted) return
    const { entry } = running
    // 正在做的那步回到未完成，重试时从它做起。
    for (const step of entry.steps) {
      if (step.status !== 'running') continue
      step.status = reason === 'unregistered' ? 'failed' : 'pending'
      step.progress = null
      if (step.status === 'failed') step.finishedAt = now()
      else step.startedAt = null
    }
    entry.track = null
    if (reason === 'cancel') {
      this.finish(entry, 'cancelled', null)
      this.log(entry, message ?? '已取消，正在停止')
    } else if (reason === 'unregistered') {
      this.finish(entry, 'failed', {
        code: ErrorCodes.interrupted,
        message: '任务所属的插件停止了，任务被中断，可以重试',
        details: {},
      })
      this.log(entry, '任务所属的插件停止了，任务被中断')
    } else {
      this.log(entry, '后端关闭，任务停止')
    }
    running.controller.abort()
  }

  private finish(entry: Entry, status: TaskStatus, error: ErrorBody | null): void {
    entry.status = status
    entry.error = error
    entry.finishedAt = now()
    this.save(entry)
    try {
      this.options.onSettled?.(this.view(entry))
    } catch (failure) {
      this.options.warn?.(`任务 ${entry.id} 结束通知出错`, failure)
    }
  }

  // ---- 存取 ----

  private save(entry: Entry): void {
    this.options.table.update(entry.id, {
      status: entry.status,
      seq: entry.seq,
      steps: JSON.stringify(entry.steps),
      error: entry.error ? JSON.stringify(entry.error) : null,
      started_at: entry.startedAt,
      finished_at: entry.finishedAt,
      notes: JSON.stringify(entry.notes),
    })
  }

  private fromRow(row: TaskRow): Entry {
    return {
      id: row.id,
      type: row.type,
      owner: row.owner,
      status: row.status,
      seq: row.seq,
      target: { type: row.target_type, id: row.target_id },
      belongsTo: row.belongs_type !== null && row.belongs_id !== null ? { type: row.belongs_type, id: row.belongs_id } : null,
      uses: JSON.parse(row.uses) as TaskResource[],
      // 旧版本存下的步骤没有计数、时间、权重这几项，读回来补成 null。
      steps: (JSON.parse(row.steps) as Array<Partial<StoredStep> & TaskStep>).map((step) => ({
        ...step,
        completed: step.completed ?? null,
        total: step.total ?? null,
        startedAt: step.startedAt ?? null,
        finishedAt: step.finishedAt ?? null,
        weight: step.weight ?? null,
      })),
      payload: JSON.parse(row.payload),
      notes: row.notes ? (JSON.parse(row.notes) as Record<string, unknown>) : {},
      error: row.error ? (JSON.parse(row.error) as ErrorBody) : null,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      track: null,
    }
  }

  // 对外的样子：每次都是新的对象，调用方改了也不影响队列。
  private view(entry: Entry): Task {
    return {
      id: entry.id,
      type: entry.type,
      status: entry.status,
      position: entry.status === 'queued' ? this.positionOf(entry) : null,
      steps: entry.steps.map(({ weight: _weight, ...step }) => ({ ...step })),
      progress: overallProgress(entry.steps, entry.status === 'succeeded'),
      remaining: this.remainingOf(entry),
      error: entry.error ? { ...entry.error, details: { ...entry.error.details } } : null,
      target: { ...entry.target },
      belongsTo: entry.belongsTo ? { ...entry.belongsTo } : null,
      createdAt: entry.createdAt,
      startedAt: entry.startedAt,
      finishedAt: entry.finishedAt,
    }
  }

  // 剩余时间只在运行中、有一步正在做时估，用这一步这次开跑后的进度。
  private remainingOf(entry: Entry): Task['remaining'] {
    if (entry.status !== 'running' || !entry.track) return null
    const index = entry.steps.findIndex((step) => step.status === 'running')
    if (index < 0) return null
    const later = entry.steps.slice(index + 1).filter((step) => step.status !== 'done').map((step) => step.weight)
    return entry.track.estimate(this.clock(), entry.steps[index]!.weight, later)
  }

  // 前面还有几个：正在运行的那个，加上排在它前面的。
  private positionOf(entry: Entry): number {
    let ahead = this.running && this.running.entry.status === 'running' ? 1 : 0
    for (const other of this.entries.values()) {
      if (other.status === 'queued' && other.seq < entry.seq) ahead += 1
    }
    return ahead
  }

  private logFile(id: number): string {
    return join(this.options.logDir, `${id}.log`)
  }
}
