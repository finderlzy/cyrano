// 切片的质检提示：时长、文本、音量三方面。
// 只是提示，不自动剔除；剔除与否由人工校对决定。
// 文本方面的提示随文本修改重新算，所以只存音量的测量值，提示在读的时候算。
import type { SliceHint } from '@cyrano/shared'

/** 短于这个（秒）的切片学不到什么。 */
export const MIN_SECONDS = 2
/** 长于这个（秒）的切片多半没切开，显存也吃紧。 */
export const MAX_SECONDS = 12
/** 每秒字数的正常范围。超出多半是识别漏字、多字或者识别成了别的东西。 */
export const MIN_CHARS_PER_SECOND = 1
export const MAX_CHARS_PER_SECOND = 12
/** 峰值低于它算音量太小（约 -26 dBFS）。 */
export const MIN_PEAK = 0.05
/** 连在一起、取值相同的满幅采样点超过这么多算爆音。 */
export const MAX_CLIPPED = 50

export interface SliceMeasure {
  duration: number
  text: string
  /** 峰值，0 到 1；读不出音频时为 null。 */
  peak: number | null
  rms: number | null
  /** 削顶的采样点数。 */
  clipped: number | null
}

// 只数文字：字母、数字、汉字、假名都算，标点和空白不算。
export function speechChars(text: string): number {
  return [...text].filter((char) => /[\p{L}\p{N}]/u.test(char)).length
}

/** 这些提示多半是识别错了，值得重新识别一遍；时长、音量方面的问题要靠剔除解决。 */
export function needsRecognition(hints: SliceHint[]): boolean {
  return hints.includes('text_empty') || hints.includes('speech_rate')
}

export function sliceHints(slice: SliceMeasure): SliceHint[] {
  const hints: SliceHint[] = []
  if (slice.duration < MIN_SECONDS) hints.push('too_short')
  if (slice.duration > MAX_SECONDS) hints.push('too_long')
  const chars = speechChars(slice.text)
  if (!slice.text.trim()) hints.push('text_empty')
  else if (slice.duration > 0) {
    const rate = chars / slice.duration
    if (rate < MIN_CHARS_PER_SECOND || rate > MAX_CHARS_PER_SECOND) hints.push('speech_rate')
  }
  if (slice.peak !== null && slice.peak < MIN_PEAK) hints.push('too_quiet')
  if (slice.clipped !== null && slice.clipped > MAX_CLIPPED) hints.push('clipping')
  return hints
}
