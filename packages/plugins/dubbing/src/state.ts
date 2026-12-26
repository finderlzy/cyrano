// 台词状态和重叠的算法，与数据库和界面分开，方便单独测。
// 能不能导出和能不能重新合成是两件事：已经生成且没变过的音频，即使声音来源插件关了或模型删了，也照样能导出；
// 只是不能再合成，原因随台词返回，界面上提示。
import { isTaskActive, type DubbingLineState, type DubbingStaleReason, type TaskStatus } from '@cyrano/shared'

export interface LineStateInput {
  /** 这一句选的来源；null 跟随默认。 */
  voice: string | null
  /** 实际解析出的来源；静音为 silent，没有可用来源为 null。 */
  sourceId: string | null
  /** 有没有已合成的音频文件。 */
  hasAudio: boolean
  /** 音频文件记录在，但磁盘上不在了。 */
  audioMissing: boolean
  audioDuration: number | null
  text: string
  /** 下面几项是合成时记下的快照。 */
  synthText: string | null
  synthSource: string | null
  synthModelId: number | null
  synthReferenceId: number | null
  /** 这一句实际用的模型和参考音频。 */
  modelId: number | null
  referenceId: number | null
  /** 有排队或运行中的合成任务还要做这一句，见 synthesizingLines。 */
  taskActive: boolean
  /** 现在不能重新合成的原因；能合成或静音为 null。 */
  synthesizeReason: string | null
  /** 整条音轨变声的句子：参考音频一栏放的是变声设置的修订号，变了说“换了变声设置”。 */
  track?: boolean
}

export interface LineStateResult {
  state: DubbingLineState
  reason: string | null
  /** 只有已过期时才有：变了哪几项。 */
  staleReasons?: DubbingStaleReason[]
}

const staleWords: Record<DubbingStaleReason, string> = {
  text: '改了文字',
  voice: '换了声音',
  model: '换了模型',
  reference: '换了参考音频',
  conversion: '换了变声设置',
}

/** 过期原因写成界面上的话，几项用顿号连起来；没有为 null。 */
export function staleLabel(reasons: DubbingStaleReason[]): string | null {
  return reasons.length ? reasons.map((reason) => staleWords[reason]).join('、') : null
}

/** 算出一句的状态。已经生成且没变的音频优先，其次才看能不能再合成。 */
export function resolveLineState(input: LineStateInput): LineStateResult {
  if (input.voice === 'silent') return { state: 'silent', reason: null }
  if (input.taskActive) return { state: 'synthesizing', reason: null }

  // 没有可用来源时，用合成时记下的来源来比，插件关掉不会让已生成的音频作废。
  const expectedSource = input.sourceId ?? input.synthSource
  const changed: DubbingStaleReason[] = []
  if (input.synthText !== input.text) changed.push('text')
  if (input.synthSource !== expectedSource) changed.push('voice')
  // 换了声音来源，模型和参考音频在两个来源里不是同一回事，不再逐项比。
  else {
    if (input.synthModelId !== input.modelId) changed.push('model')
    if (input.synthReferenceId !== input.referenceId) changed.push(input.track ? 'conversion' : 'reference')
  }

  if (input.hasAudio && !changed.length) return { state: 'ready', reason: input.synthesizeReason }
  if (input.audioMissing) {
    return { state: 'missing', reason: '合成的音频文件不在了，需要重新合成' }
  }
  if (!input.hasAudio) {
    return input.synthesizeReason
      ? { state: 'missing', reason: input.synthesizeReason }
      : { state: 'pending', reason: null }
  }
  return { state: 'stale', reason: `需要重新生成：${staleLabel(changed)}`, staleReasons: changed }
}

export interface OverlapInput {
  id: number
  index: number
  start: number
  end: number
  /** 已合成音频的时长；没有就用 end 算。 */
  audioDuration: number | null
}

export interface OverlapResult {
  id: number
  /** 这一句盖到了下一句的开始时间。 */
  overlap: boolean
}

// 时间存三位小数，差半毫秒以内不算盖到。
const EPSILON = 0.0005

/**
 * 按开始时间排好，逐句看它实际放到哪里结束。
 * 标的是盖到下一句的那一句；下一句不因为被盖住而标红。
 */
export function markOverlaps(lines: OverlapInput[]): Map<number, boolean> {
  const sorted = [...lines].sort((a, b) => a.start - b.start || a.index - b.index)
  const result = new Map<number, boolean>()
  for (const [position, line] of sorted.entries()) {
    const next = sorted[position + 1]
    result.set(line.id, next ? lineEnd(line) > next.start + EPSILON : false)
  }
  return result
}

/** 这一句实际占到的结束时间。 */
export function lineEnd(line: OverlapInput): number {
  return line.audioDuration !== null && line.audioDuration > 0 ? line.start + line.audioDuration : line.end
}

// ---- 哪些句子在合成中 ----
// 不另存状态，由合成任务的参数和它记下的进展推出来：任务是唯一说了算的地方，
// 用通用的“重试”重跑任务时，句子随之显示为合成中，不需要配音插件插手。

/** 合成任务记下的进展：成功的句子（重试时保留）和这次开跑后失败的句子（每次开跑清空）。 */
export interface SynthesisNotes {
  done?: number[]
  failed?: number[]
}

/** 推句子状态要用到的一个合成任务。 */
export interface SynthesisTaskInfo {
  status: TaskStatus
  lineIds: number[]
  notes: SynthesisNotes
}

/**
 * 这个任务还算“合成中”的句子：任务在排队或运行，参数里有它，且还没做完；
 * 运行中时这次已经失败的也不算（等着用户看出错原因）。排队时没做完的都算，重试排队后照样显示合成中。
 */
export function synthesizingLines(task: SynthesisTaskInfo): Set<number> {
  if (!isTaskActive(task.status)) return new Set()
  const finished = new Set(task.notes.done ?? [])
  if (task.status === 'running') for (const id of task.notes.failed ?? []) finished.add(id)
  return new Set(task.lineIds.filter((id) => !finished.has(id)))
}

/**
 * 这次开跑要合成哪些句子：参数里的句子去掉已记为做完的；
 * 不是强制重新生成时，再去掉已经就绪的（例如别的任务已经合成好）。
 * 强制的句子不会因为“已就绪”被跳过，重试也只补这个任务里还没做完的。
 */
export function linesToSynthesize(
  payload: { lineIds: number[]; force?: boolean },
  done: readonly number[],
  ready: ReadonlySet<number>,
): number[] {
  const finished = new Set(done)
  return payload.lineIds.filter((id) => !finished.has(id) && (payload.force || !ready.has(id)))
}
