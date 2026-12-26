// 任务的总进度和剩余时间。与队列分开，时间由调用方传入，方便单独测。
//
// 剩余时间只看“当前这一步、这次开跑以后”报上来的进度：
// 重试前做完的步骤、步骤内部续上的进度（例如从存档续训）都不算进速度，否则会估得过快。
// 各步耗时差别很大，所以后面的步骤不按步数平均摊，只按发起方写的相对耗时（权重）往后推；
// 有一步没写权重就不推。估不准（数据太少、停滞、上下限差太多）宁可不给。
import type { TaskRemaining, TaskStepStatus } from '@cyrano/shared'

/** 最近多久的速度算“近来的速度”。 */
export const RECENT_WINDOW_MS = 3 * 60_000
/** 第一次报进度后不到这么久不估。 */
export const MIN_ELAPSED_MS = 20_000
/** 这次开跑以来进度涨不到这么多不估。 */
export const MIN_GAIN = 0.02
/** 上限超过下限这么多倍，说明估不准，不给。 */
export const MAX_SPREAD = 3
/** 往后推的步骤：下限乘这个数，上限乘它的倒数。 */
const LATER_SLACK = 0.5

interface Sample {
  at: number
  value: number
}

/**
 * 一步这次开跑后的进度记录。
 * 只留最近 RECENT_WINDOW_MS 内的采样，加上窗口外最新的一个作起点，内存不会随时长增长。
 */
export class ProgressTrack {
  /**
   * 这次开跑后第一次报上来的进度和时刻，作为起点：
   * 之前的（续上的）进度不算这次做的；开跑到第一次报进度之间的准备（例如加载模型）已经过去，也不算。
   */
  private first: Sample | null = null
  private samples: Sample[] = []

  record(value: number, at: number): void {
    if (!Number.isFinite(value)) return
    if (this.first === null) this.first = { at, value }
    const last = this.samples.at(-1)
    // 一秒内报多次只留最后一次。
    if (last && at - last.at < 1000) last.value = value
    else this.samples.push({ at, value })
    // 窗口外的只留最新的一个，作近来速度的起点。
    const edge = at - RECENT_WINDOW_MS
    while (this.samples.length > 2 && this.samples[1]!.at <= edge) this.samples.shift()
  }

  /** 现在的进度；还没报过为 null。 */
  current(): number | null {
    return this.samples.at(-1)?.value ?? null
  }

  /**
   * 剩余秒数的范围。
   * weight 是当前这步的权重，later 是后面还没做的各步的权重（null 表示没写）。
   */
  estimate(now: number, weight: number | null, later: Array<number | null>): TaskRemaining | null {
    const last = this.samples.at(-1)
    if (!last || this.first === null) return null
    const elapsed = now - this.first.at
    const progress = last.value
    if (elapsed < MIN_ELAPSED_MS || progress - this.first.value < MIN_GAIN) return null

    // 这次开跑以来的速度：从第一次报进度算起。
    const overall = (progress - this.first.value) / elapsed
    // 近来的速度：起点是窗口外最新的采样，没有就是第一次报的那个。
    const edge = now - RECENT_WINDOW_MS
    const anchor = [...this.samples].reverse().find((sample) => sample.at <= edge) ?? this.first
    const recent = now > anchor.at ? (progress - anchor.value) / (now - anchor.at) : 0
    // 近来停住了：说不准什么时候能动，不给。
    if (!(recent > 0) || !(overall > 0)) return null

    const left = Math.max(0, 1 - progress)
    const fast = Math.max(overall, recent)
    const slow = Math.min(overall, recent)
    let low = left / fast
    let high = left / slow

    const laterWeight = later.reduce<number | null>((sum, item) => (sum === null || item === null ? null : sum + item), 0)
    if (laterWeight === null) return null
    if (laterWeight > 0) {
      if (weight === null || weight <= 0) return null
      // 当前这一整步要多久，按权重换算到后面各步；后面的步骤更没把握，范围放宽。
      const ratio = laterWeight / weight
      low += (ratio / fast) * LATER_SLACK
      high += (ratio / slow) / LATER_SLACK
    }
    if (high > low * MAX_SPREAD) return null
    return { low: Math.round(low / 1000), high: Math.round(high / 1000) }
  }
}

/** 算总进度用到的一步。 */
export interface WeightedStep {
  status: TaskStepStatus
  progress: number | null
  completed: number | null
  total: number | null
  /** 没写为 null，按 1 算。 */
  weight: number | null
}

/** 一步现在的完成比例：报了进度用进度，只报了条数用条数。 */
export function stepFraction(step: Pick<WeightedStep, 'progress' | 'completed' | 'total'>): number | null {
  if (step.progress !== null) return step.progress
  if (step.completed !== null && step.total) return Math.min(1, step.completed / step.total)
  return null
}

/** 总进度：已完成步骤的权重加当前步的权重乘它的进度，除以总权重；权重全为 0 时各步一样重。 */
export function overallProgress(steps: WeightedStep[], succeeded: boolean): number {
  if (succeeded) return 1
  const all = steps.reduce((sum, step) => sum + (step.weight ?? 1), 0)
  const weightOf = (step: WeightedStep) => (all > 0 ? (step.weight ?? 1) : 1)
  const total = all > 0 ? all : steps.length
  if (!total) return 0
  let done = 0
  for (const step of steps) {
    if (step.status === 'done') done += weightOf(step)
    else if (step.status === 'running') done += weightOf(step) * (stepFraction(step) ?? 0)
  }
  return Math.min(1, Math.max(0, done / total))
}
