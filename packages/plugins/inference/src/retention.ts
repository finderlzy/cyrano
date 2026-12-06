// 推理记录按时间自动清理：发起超过保留天数的记录连同音频删掉。
// 保留天数写在插件配置文件里推理插件的设置中（retentionDays），默认 7 天。
// 启动时清一次，之后每小时清一次；排队或进行中的推理不删，等下一轮再看。

export const defaultRetentionDays = 7

/** 多久清一次。保留以天计，一小时的误差无关紧要。 */
export const sweepIntervalMs = 60 * 60 * 1000

const dayMs = 24 * 60 * 60 * 1000

/** 清理用到的存储能力，只要这两样。 */
export interface RetentionStore {
  createdBefore(cutoff: Date): number[]
  remove(id: number): Promise<void>
}

export interface SweepOptions {
  store: RetentionStore
  retentionDays: number
  /** 这条推理是否还被排队中或运行中的任务占着。 */
  inUse(id: number): boolean
  now?: Date
  warn?(message: string, error?: unknown): void
}

// 写得不对时不让插件起不来：提醒一声，按默认值继续。
export function resolveRetentionDays(
  settings: Record<string, unknown>,
  warn: (message: string) => void,
): number {
  const value = settings.retentionDays
  if (value === undefined) return defaultRetentionDays
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  warn(`推理插件的 retentionDays 必须是正数，当前为 ${JSON.stringify(value)}，按默认的 ${defaultRetentionDays} 天`)
  return defaultRetentionDays
}

/** 清一次，返回删掉的编号。删某一条出错只记下，不影响其余的。 */
export async function sweepExpired(options: SweepOptions): Promise<number[]> {
  const now = options.now ?? new Date()
  const cutoff = new Date(now.getTime() - options.retentionDays * dayMs)
  const removed: number[] = []
  for (const id of options.store.createdBefore(cutoff)) {
    if (options.inUse(id)) continue
    try {
      await options.store.remove(id)
      removed.push(id)
    } catch (error) {
      options.warn?.(`清理过期的推理记录 ${id} 失败`, error)
    }
  }
  return removed
}

/**
 * 开始定时清理：每小时一次，返回停下的函数。启动时那一次由插件自己等着清完。
 * 上一轮还没清完就不叠着再开一轮。
 */
export function scheduleRetention(options: Omit<SweepOptions, 'now'>): () => void {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await sweepExpired(options)
    } catch (error) {
      options.warn?.('清理过期的推理记录失败', error)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), sweepIntervalMs)
  return () => clearInterval(timer)
}
