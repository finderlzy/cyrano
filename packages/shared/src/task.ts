// 任务队列的共享约定：任务的形状（前后端共用）和任务队列插件对其他插件提供的服务。
// 清洗、训练、推理各自登记任务类型；排队、显卡互斥、取消、重试、持久化由任务队列统一负责。
import type { ErrorBody } from './error'

/** 任务状态。 */
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export const taskStatuses: readonly TaskStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled']

/** 还没结束的任务：排队中或运行中。 */
export function isTaskActive(status: TaskStatus): boolean {
  return status === 'queued' || status === 'running'
}

/** 步骤状态。取消时正在做的那一步回到 pending，重试时从它做起。 */
export type TaskStepStatus = 'pending' | 'running' | 'done' | 'failed'

export interface TaskStep {
  id: string
  name: string
  status: TaskStepStatus
  /** 0 到 1；还没开始或报不出进度时为 null。 */
  progress: number | null
  /** 按条数做的步骤（例如配音合成按句）：已完成几条、共几条；别的步骤为 null。 */
  completed: number | null
  total: number | null
  /** 这一步这次开跑、结束的时间；还没开跑为 null。重试时没做完的步骤清空。 */
  startedAt: string | null
  finishedAt: string | null
}

/** 剩余时间的估算范围，秒。估不准时整个为 null，界面不显示。 */
export interface TaskRemaining {
  low: number
  high: number
}

/** GET /api/tasks/summary 的响应：按全部任务数，不分页。 */
export interface TaskSummary {
  running: number
  queued: number
  failed: number
}

/** 一个业务资源：类型加编号，例如 { type: 'training', id: 3 }。 */
export interface TaskResource {
  type: string
  id: number
}

/** GET /api/tasks/{id} 的响应，见 docs/api.md 2.1 节。 */
export interface Task {
  id: number
  /** 任务类型：清洗、GSV 训练/推理、RVC 训练/推理、配音生成或导出。 */
  type: string
  status: TaskStatus
  /** 排队中时前面还有几个任务（含正在运行的那个）；不在排队时为 null。 */
  position: number | null
  steps: TaskStep[]
  error: ErrorBody | null
  /**
   * 整个任务的完成比例，0 到 1：已完成步骤的权重加当前步的权重乘它的进度，除以总权重。
   * 成功为 1。
   */
  progress: number
  /** 剩余时间，只在运行中且估得准时给，见 TaskQueue 的估算。 */
  remaining: TaskRemaining | null
  /** 所属业务资源。 */
  target: TaskResource
  /** 归属：任务属于哪个角色（type 为 character）或配音工程（type 为 dubbing），供界面跳回去；说不清归属的为 null。 */
  belongsTo: TaskResource | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

/** GET /api/tasks/{id}/log 的响应。 */
export interface TaskLog {
  lines: string[]
}

/** 执行一步时拿到的东西。 */
export interface TaskStepContext<P = unknown> {
  /** 任务当前的样子（只读快照）。 */
  task: Task
  /** 正在做的步骤编号。 */
  step: string
  /** 发起时交给任务队列的参数，原样取回。 */
  payload: P
  /** 取消、插件关闭、宿主退出时触发。收到后要尽快停下并结束子进程。 */
  signal: AbortSignal
  /** 报告这一步的进度，0 到 1。 */
  progress(fraction: number): void
  /** 报告按条数做的步骤：已完成几条、共几条；已完成数不会超过总数。 */
  count(completed: number, total: number): void
  /** 写一行任务日志。 */
  log(line: string): void
  /** 记一条随任务存库的信息，同名覆盖；重试时保留。值要能存成 JSON。 */
  note(key: string, value: unknown): void
  /** 任务记下的全部信息（副本）。 */
  notes(): Record<string, unknown>
}

/**
 * 一种任务类型的执行方式。
 * 任务队列按任务的步骤依次调用 run；已完成的步骤重试时不再调用。
 * run 正常返回即这一步完成，抛错即任务失败（AppError 的错误码和信息原样记进任务的 error）。
 */
export interface TaskTypeDefinition<P = unknown> {
  type: string
  run(context: TaskStepContext<P>): Promise<void>
}

/** 发起任务时的一步。 */
export interface TaskStepInput {
  id: string
  name: string
  /**
   * 相对耗时，用来算总进度和往后推剩余时间；默认 1，几秒就完的步骤写 0。
   * 没写的步骤算总进度时按 1，但剩余时间不会往它身上推。
   */
  weight?: number
}

/** 任务连同参数和记下的信息，给发起任务的插件自己查进展用。 */
export interface TaskInspection<P = unknown> {
  task: Task
  payload: P
  notes: Record<string, unknown>
}

export interface EnqueueTaskInput<P = unknown> {
  type: string
  /** 所属业务资源。 */
  target: TaskResource
  /** 步骤编号和名称，按执行顺序排列，至少一步。步骤由发起方按具体情况决定（例如清洗跳过哪几步）。 */
  steps: Array<TaskStepInput>
  /** 交给 run 的参数，要能存成 JSON。 */
  payload?: P
  /**
   * 任务还会用到的其他资源，例如推理用到的角色、模型、参考音频。
   * 它们和 target 一起算“正被任务使用”，排队或运行期间不能删除。
   */
  uses?: TaskResource[]
  /** 归属的角色或配音工程，界面据此把任务和它所属的地方连起来。 */
  belongsTo?: TaskResource
}

export interface TaskService {
  /** 登记任务类型。登记挂在调用方名下，调用方关闭时自动撤销，它排队或运行中的任务随之取消。 */
  define<P>(definition: TaskTypeDefinition<P>): void
  /** 发起任务，立即返回排队中的任务。 */
  enqueue<P>(input: EnqueueTaskInput<P>): Task
  get(id: number): Task | undefined
  /** 任务连同参数和记下的信息；没有这个任务为 undefined。 */
  inspect<P = unknown>(id: number): TaskInspection<P> | undefined
  /** 取消排队中或运行中的任务。 */
  cancel(id: number): Task
  /** 重试失败或已取消的任务：排到队尾，已完成的步骤保留。规则同 POST /api/tasks/{id}/retry。 */
  retry(id: number): Task
  /**
   * 把失败或已取消的任务里一个没做完的步骤去掉（例如用户选了跳过）。
   * 任务不是失败或已取消抛 409（task_not_retryable）；没有这一步、这一步已完成、或去掉后一步都不剩，抛普通错误。
   */
  dropStep(id: number, step: string): Task
  /** 所属资源是它的任务里最近发起的一个（不论状态）；没有为 undefined。 */
  latestOf(resource: TaskResource): Task | undefined
  /** 任务日志的全部行（每行带时间前缀）。任务不存在抛 404。 */
  log(id: number): string[]
  /** 正在使用这个资源（作为所属资源或用到的资源）、且排队中或运行中的任务。 */
  usersOf(resource: TaskResource): Task[]
}

declare module 'cordis' {
  interface Context {
    task: TaskService
  }
  interface Events {
    /** 任务结束（成功、失败或取消）。业务插件据此更新自己的资源。 */
    'task/settled'(task: Task): void
  }
}
