// 文稿工程的排时间：没有原来的画面和声音，每句从上一句结束后留一小段空再开始。
// 一句占多长：生成过就用合成出来的长度，没生成过按文字长短估一个；改了前面某句，后面的跟着挪。
// 与数据库分开，方便单独测。
import { SCRIPT_LINE_GAP } from '@cyrano/shared'

/** 一句最短占多长，秒。 */
const MIN_SECONDS = 0.8
/** 中日文每个字大约念多久，秒。 */
const SECONDS_PER_CJK = 0.25
/** 其他文字每个字母或数字大约念多久，秒。 */
const SECONDS_PER_LETTER = 0.07

const round = (value: number) => Math.round(value * 1000) / 1000

/** 按文字长短估一句要念多久。标点和空白不算。 */
export function estimateDuration(text: string): number {
  let cjk = 0
  let letters = 0
  for (const char of text) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)) cjk++
    else if (/[\p{L}\p{N}]/u.test(char)) letters++
  }
  return round(Math.max(MIN_SECONDS, cjk * SECONDS_PER_CJK + letters * SECONDS_PER_LETTER))
}

export interface LayoutInput {
  id: number
  /** 已生成的音频时长；没生成过为 null。 */
  audioDuration: number | null
  text: string
  /** 静音的句子不放声音，只按估的时长占一段位置。 */
  silent?: boolean
}

export interface LayoutResult {
  id: number
  start: number
  end: number
  /** 时长是估的。 */
  estimated: boolean
}

/** 按先后顺序依次排：第一句从 0 开始，后一句接在前一句结束的 SCRIPT_LINE_GAP 秒之后。 */
export function layoutSequential(lines: LayoutInput[]): LayoutResult[] {
  const result: LayoutResult[] = []
  let cursor = 0
  for (const line of lines) {
    const known = !line.silent && line.audioDuration !== null && line.audioDuration > 0
    const duration = known ? round(line.audioDuration!) : estimateDuration(line.text)
    const start = round(cursor)
    const end = round(start + duration)
    result.push({ id: line.id, start, end, estimated: !known })
    cursor = end + SCRIPT_LINE_GAP
  }
  return result
}
