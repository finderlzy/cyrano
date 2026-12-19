// 前端公共的任务轮询，规则见 docs/api.md 2.2 节。各页面（清洗、训练、推理）都用它，不各写一套。
//
// 做法：本地按编号存一份任务；页面订阅关心的任务。
// 只要有订阅者、且订阅的任务里有排队中或运行中的，就每隔一段时间逐个读一次，读到的整个替换本地那份；
// 都结束了或没人订阅了就停。上一轮没读完不开下一轮。
// 这里不碰界面，所以能单独测；React 的部分在 task-view.tsx。
import { isTaskActive, type Paginated, type Task } from '@cyrano/shared'

/** 轮询间隔。任务以分钟计，晚一两秒看到进度没有影响。 */
export const TASK_POLL_INTERVAL_MS = 1500

export interface TaskStoreOptions {
  fetchTask(id: number): Promise<Task>
  /** query 是查询串，不带问号，例如 status=queued,running。 */
  fetchList(query: string): Promise<Paginated<Task>>
  intervalMs?: number
}

interface Watcher {
  ids: Set<number>
  listener: () => void
}

export class TaskStore {
  private readonly tasks = new Map<number, Task>()
  private readonly watchers = new Set<Watcher>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private polling = false

  constructor(private readonly options: TaskStoreOptions) {}

  get(id: number): Task | undefined {
    return this.tasks.get(id)
  }

  /** 换上一份新的任务（读到的、取消或重试接口返回的），通知订阅者，需要时开始轮询。 */
  set(task: Task): void {
    this.tasks.set(task.id, task)
    for (const watcher of this.watchers) if (watcher.ids.has(task.id)) watcher.listener()
    this.schedule()
  }

  /** 读一次任务列表，列表里的任务都换成新的。进入页面时用。 */
  async loadList(query: string): Promise<Paginated<Task>> {
    const list = await this.options.fetchList(query)
    for (const task of list.items) this.set(task)
    return list
  }

  /** 订阅一组任务，返回取消订阅的函数。本地还没有的先读一次。 */
  watch(ids: number[], listener: () => void): () => void {
    const watcher: Watcher = { ids: new Set(ids), listener }
    this.watchers.add(watcher)
    const missing = ids.filter((id) => !this.tasks.has(id))
    if (missing.length) void this.refresh(missing)
    this.schedule()
    return () => {
      this.watchers.delete(watcher)
      if (!this.activeIds().length) this.stop()
    }
  }

  // 订阅了、且还没结束的任务。
  private activeIds(): number[] {
    const ids = new Set<number>()
    for (const watcher of this.watchers) {
      for (const id of watcher.ids) {
        const task = this.tasks.get(id)
        if (task && isTaskActive(task.status)) ids.add(id)
      }
    }
    return [...ids]
  }

  private schedule(): void {
    if (this.timer || this.polling || !this.activeIds().length) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, this.options.intervalMs ?? TASK_POLL_INTERVAL_MS)
  }

  private stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async tick(): Promise<void> {
    const ids = this.activeIds()
    if (!ids.length) return
    this.polling = true
    try {
      await this.refresh(ids)
    } finally {
      this.polling = false
    }
    this.schedule()
  }

  // 逐个读；读失败的留着旧的那份，下一轮再读。
  private async refresh(ids: number[]): Promise<void> {
    await Promise.all(
      ids.map(async (id) => {
        try {
          this.set(await this.options.fetchTask(id))
        } catch {
          // 网络抖动或后端重启，下一轮再试。
        }
      }),
    )
  }
}

// ---- 显示文字 ----

const statusLabels: Record<Task['status'], string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
}

const typeLabels: Record<string, string> = {
  preprocess: '清洗',
  training: '训练',
  inference: '推理',
  dubbing: '配音生成',
  'dubbing-recognize': '识别台词',
  export: '导出',
}

export function taskStatusLabel(status: Task['status']): string {
  return statusLabels[status] ?? status
}

export function taskTypeLabel(type: string): string {
  return typeLabels[type] ?? type
}

/** 排队位置的说法；不在排队时为 null。 */
export function taskPositionLabel(task: Task): string | null {
  if (task.status !== 'queued' || task.position === null) return null
  return task.position === 0 ? '即将开始' : `前面还有 ${task.position} 个任务`
}

/** 进度换成整数百分比；没有进度时为 null。 */
export function progressPercent(progress: number | null): number | null {
  return progress === null ? null : Math.round(progress * 100)
}

// ---- 顶栏入口和浮层 ----

const titles: Record<string, string> = {
  preprocess: '清洗',
  training: 'GSV 训练',
  inference: 'GSV 推理',
  'rvc-training': 'RVC 训练',
  'rvc-inference': 'RVC 变声',
  dubbing: '配音合成',
  'dubbing-recognize': '识别台词',
  export: '导出',
}

/** 任务给用户看的名字；没见过的类型原样显示。 */
export function taskTitle(type: string): string {
  return titles[type] ?? type
}

export interface TaskCounts {
  running: number
  queued: number
  failed: number
}

export function taskCounts(tasks: Task[]): TaskCounts {
  const counts: TaskCounts = { running: 0, queued: 0, failed: 0 }
  for (const task of tasks) {
    if (task.status === 'running') counts.running += 1
    else if (task.status === 'queued') counts.queued += 1
    else if (task.status === 'failed') counts.failed += 1
  }
  return counts
}

/** 顶栏入口上的文字。有任务在做时写运行中几个、排队几个；只有出错的就写出错几个。 */
export function taskEntryLabel(counts: TaskCounts): string {
  if (counts.running || counts.queued) return `运行中 ${counts.running} · 排队 ${counts.queued}`
  if (counts.failed) return `出错 ${counts.failed}`
  return '没有任务'
}

/** 还没被点开看过的失败任务编号。顶栏只给这些标红，看过的不再提醒。 */
export function unseenFailedIds(tasks: ReadonlyArray<Pick<Task, 'id' | 'status'>>, seen: ReadonlySet<number>): number[] {
  return tasks.filter((task) => task.status === 'failed' && !seen.has(task.id)).map((task) => task.id)
}

/** 把列表里的失败任务记成已看过；没有新的就原样返回，避免多画一次。 */
export function markFailedSeen(seen: ReadonlySet<number>, tasks: ReadonlyArray<Pick<Task, 'id' | 'status'>>): ReadonlySet<number> {
  const next = new Set(seen)
  for (const task of tasks) if (task.status === 'failed') next.add(task.id)
  return next.size === seen.size ? seen : next
}

/** 整个任务的完成比例（整数百分比）：已完成的步骤加正在做的那步的进度。排队中没有数据，为 null。 */
export function taskOverallPercent(task: Task): number | null {
  if (task.status === 'queued' || !task.steps.length) return null
  if (task.status === 'succeeded') return 100
  let done = 0
  for (const step of task.steps) {
    if (step.status === 'done') done += 1
    else if (step.status === 'running') done += step.progress ?? 0
  }
  return Math.round((done / task.steps.length) * 100)
}

/** 出错时给用户看的话：在哪一步、出了什么；没有失败步骤或原因里已经写明了步骤就只给原因。 */
export function taskErrorText(task: Task): string | null {
  if (!task.error) return null
  const failed = task.steps.find((step) => step.status === 'failed')
  if (!failed || task.error.message.includes(failed.name)) return task.error.message
  return `${failed.name}出错：${task.error.message}`
}

const popoverOrder: Record<Task['status'], number> = { running: 0, queued: 1, failed: 2, cancelled: 3, succeeded: 4 }

/** 浮层里的顺序：运行中、排队中（按排队先后）、出错，其余在后；其余各类按新到旧。 */
export function sortTasksForPopover(tasks: Task[]): Task[] {
  return [...tasks].sort(
    (a, b) =>
      popoverOrder[a.status] - popoverOrder[b.status] ||
      (a.status === 'queued' ? a.id - b.id : b.id - a.id),
  )
}

/** 从地址的查询串里取一个编号，没有或不合法为 null。 */
export function readIdParam(search: string, key: string): number | null {
  const raw = new URLSearchParams(search).get(key)
  if (raw === null || !/^\d+$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id >= 1 ? id : null
}
