// 公共的任务进度：轮询的 React 接口，以及就地显示进度的组件位置。
// 各页面拿到 taskId 后用 useTask 读任务，用 TaskProgress 显示；
// 进度条、出错、取消、重试、日志的界面由任务插件的客户端部分放进来，任务插件关掉，这些界面随之消失。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { Paginated, Task, TaskSummary } from '@cyrano/shared'
import { apiGet, apiRequest } from './index'
import { TaskStore, readIdParam } from './tasks'

/** 全前端共用的一份，同一个任务无论几处在看都只轮询一次。 */
export const taskStore = new TaskStore({
  fetchTask: (id) => apiGet<Task>(`/api/tasks/${id}`),
  fetchList: (query) => apiGet<Paginated<Task>>(`/api/tasks${query ? `?${query}` : ''}`),
})

/** 运行中、排队中、出错的任务各有几个，按全部任务数。 */
export function fetchTaskSummary(): Promise<TaskSummary> {
  return apiGet<TaskSummary>('/api/tasks/summary')
}

/** 取消任务，并用返回的任务换掉本地那份。 */
export async function cancelTask(id: number): Promise<Task> {
  const task = await apiRequest<Task>(`/api/tasks/${id}/cancel`, { method: 'POST' })
  taskStore.set(task)
  return task
}

/** 重试任务，并用返回的任务换掉本地那份（随即开始轮询）。 */
export async function retryTask(id: number): Promise<Task> {
  const task = await apiRequest<Task>(`/api/tasks/${id}/retry`, { method: 'POST' })
  taskStore.set(task)
  return task
}

// 订阅一组任务；任务有变化就重画。组件卸下（离开页面）时自动取消订阅，轮询随之停下。
function useWatched(ids: number[]): Task[] {
  const key = ids.join(',')
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (!ids.length) return
    return taskStore.watch(ids, () => setVersion((value) => value + 1))
    // 依赖写 key 而不是 ids：每次重画 ids 都是新数组，内容没变就不该重新订阅。
  }, [key])
  return ids.map((id) => taskStore.get(id)).filter((task): task is Task => task !== undefined)
}

/** 跟进一个任务，没结束就一直轮询。id 为 null 时什么都不做。 */
export function useTask(id: number | null): Task | undefined {
  return useWatched(id === null ? [] : [id])[0]
}

export interface TaskListState {
  tasks: Task[]
  total: number
  loading: boolean
  error: string | null
  /** 重新读一次列表。 */
  reload(): Promise<void>
}

/**
 * 进入页面时读一次任务列表，列表里有排队或运行中的就开始轮询。
 * query 是查询串，例如 "status=queued,running&page=1"。
 */
export function useTaskList(query: string): TaskListState {
  const [ids, setIds] = useState<number[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const reload = useCallback(async () => {
    try {
      const list = await taskStore.loadList(query)
      if (!alive.current) return
      setIds(list.items.map((task) => task.id))
      setTotal(list.total)
      setError(null)
    } catch (reason) {
      if (alive.current) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [query])

  useEffect(() => {
    setLoading(true)
    void reload()
  }, [reload])

  return { tasks: useWatched(ids), total, loading, error, reload }
}


export interface TaskProgressProps {
  task: Task
  /** 标题，默认是任务的名字。 */
  title?: string
  /** 显示取消、重试按钮，默认显示。 */
  actions?: boolean
  /** 显示“看日志”，默认显示。 */
  logs?: boolean
  /** 显示各步骤的列表，默认显示；调用方自己画了各步骤时关掉。 */
  steps?: boolean
  /** 标题下面的一行，例如“属于 伊吕波”。 */
  subtitle?: ReactNode
  /** 剩余时间等还没有数据的位置，有了再传。 */
  remaining?: ReactNode
  /** 重试按钮上的字，默认“重试”；出错后从某一步继续的地方写成“从去混响继续”。 */
  retryLabel?: string
  /** 出错或取消后，和重试按钮并排的其他操作，例如“跳过这一步”。 */
  extraActions?: ReactNode
}

// 任务进度组件的放置处。任务插件放进来，各页面经 TaskProgress 取用。
// 用模块里的一份而不是服务：各页面的组件拿不到插件上下文。放入的登记挂在放入者名下，会随它撤销。
const progressSlot: {
  component: ComponentType<TaskProgressProps> | null
  listeners: Set<() => void>
} = { component: null, listeners: new Set() }

export const taskProgressSlot = {
  /** 放入组件。返回撤销的函数，交给 ctx.effect 使用。 */
  set(component: ComponentType<TaskProgressProps>): () => void {
    progressSlot.component = component
    for (const listener of progressSlot.listeners) listener()
    return () => {
      if (progressSlot.component !== component) return
      progressSlot.component = null
      for (const listener of progressSlot.listeners) listener()
    }
  },
  get(): ComponentType<TaskProgressProps> | null {
    return progressSlot.component
  },
}

function subscribeSlot(listener: () => void): () => void {
  progressSlot.listeners.add(listener)
  return () => progressSlot.listeners.delete(listener)
}

/** 就地显示一个任务：进度、出错、取消、重试、看日志。组件由任务插件提供，它没开时什么都不显示。 */
export function TaskProgress(props: TaskProgressProps) {
  const Component = useSyncExternalStore(subscribeSlot, () => progressSlot.component)
  return Component ? <Component {...props} /> : null
}

/** 取地址查询串里的编号（例如 ?id=3），地址变化时跟着变。供“跳回角色、工程”用。 */
export function useQueryId(key = 'id'): number | null {
  const search = useSyncExternalStore(subscribeLocation, () => window.location.search)
  return readIdParam(search, key)
}

function subscribeLocation(listener: () => void): () => void {
  window.addEventListener('popstate', listener)
  return () => window.removeEventListener('popstate', listener)
}
