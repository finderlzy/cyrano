// 当前任务：任务队列执行每一步时，把“正在做哪个任务”放进 Node 的异步上下文，
// 这一步里不论调用多深都能经 currentTask() 查到，调用链上不用层层传任务编号。
// 不在任务里（例如导入模型时的检查）调用返回 undefined。
import { AsyncLocalStorage } from 'node:async_hooks'

export interface TaskScope {
  readonly id: number
  /** 取消、插件关闭、宿主退出时触发。 */
  readonly signal: AbortSignal
  /** 记一条随任务存库的信息，同名覆盖；重试时保留。 */
  note(key: string, value: unknown): void
  /** 任务记下的全部信息（副本）。 */
  notes(): Record<string, unknown>
  /** 写一行任务日志。 */
  log(line: string): void
}

const storage = new AsyncLocalStorage<TaskScope>()

/** 当前在做的任务；不在任务里为 undefined。 */
export function currentTask(): TaskScope | undefined {
  return storage.getStore()
}

/** 供任务队列用：让 fn 里的一切调用都认 scope 为当前任务。 */
export function runInTask<T>(scope: TaskScope, fn: () => T): T {
  return storage.run(scope, fn)
}
