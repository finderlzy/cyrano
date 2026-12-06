// srt 解析：只认字幕，不管配音。
// 容错以能用为准：BOM、CRLF、序号缺失或不连续、多行字幕、简单 HTML 标签都认，空字幕跳过；
// 时间轴不对时带上行号报错，让人找得到哪里坏了。
import { ErrorCodes, type ParsedDubbingLine, type ParsedLineResult } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'

export type SrtParseResult = ParsedLineResult

// 时间轴可能带定位信息，"-->" 后面多出来的部分不管。
const TIMING =
  /^\s*(\d{1,3}):(\d{1,2}):(\d{1,2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{1,2}):(\d{1,2})[,.](\d{1,3})(?:\s+.*)?$/

function seconds(hours: string, minutes: string, secs: string, millis: string): number | null {
  const h = Number(hours)
  const m = Number(minutes)
  const s = Number(secs)
  const ms = Number(millis.padEnd(3, '0').slice(0, 3))
  if (m > 59 || s > 59) return null
  return h * 3600 + m * 60 + s + ms / 1000
}

function fail(line: number, reason: string): AppError {
  return new AppError(422, ErrorCodes.srtParseFailed, `第 ${line} 行：${reason}`, { line, reason })
}

/** 去掉简单的 HTML 标签和常见的转义；换行标签留一个空格，免得两句话粘在一起。 */
export function plainText(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseSrt(content: Buffer | string): SrtParseResult {
  let text: string
  if (typeof content === 'string') text = content
  else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(content)
    } catch {
      throw new AppError(422, ErrorCodes.srtParseFailed, '字幕不是 UTF-8 编码', { line: null, reason: '不是 UTF-8 编码' })
    }
  }
  // 带不带 BOM 都行；换行统一成 \n。
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const lines = text.replace(/\r\n?/g, '\n').split('\n')

  const result: ParsedDubbingLine[] = []
  let skipped = 0
  let index = 0
  let timings = 0

  // 块与块之间正常有空行；也容忍漏了空行：遇到下一条时间轴（或编号加时间轴）就算新块。
  const startsBlock = (at: number): boolean => {
    const line = lines[at]?.trim() ?? ''
    if (TIMING.test(line)) return true
    return /^\d+$/.test(line) && TIMING.test(lines[at + 1]?.trim() ?? '')
  }

  while (index < lines.length) {
    if (!lines[index]!.trim()) {
      index += 1
      continue
    }
    const blockStart = index
    const block: string[] = []
    while (index < lines.length) {
      const line = lines[index]!
      if (!line.trim()) break
      if (block.length && startsBlock(index)) {
        // 只吃了编号、下一条正是时间轴：这是同一块。
        const sameBlock = block.length === 1 && /^\d+$/.test(block[0]!.trim()) && TIMING.test(line)
        if (!sameBlock) break
      }
      block.push(line)
      index += 1
    }

    let timingAt = -1
    for (let offset = 0; offset < Math.min(block.length, 2); offset++) {
      if (TIMING.test(block[offset]!)) {
        timingAt = offset
        break
      }
    }
    if (timingAt === -1) {
      // 有编号时，时间轴应该紧跟在编号后面。
      const expected = /^\d+$/.test(block[0]!.trim()) && block.length > 1 ? blockStart + 2 : blockStart + 1
      throw fail(expected, '缺少“开始 --> 结束”的时间轴行')
    }
    const timingLine = blockStart + timingAt + 1
    const match = TIMING.exec(block[timingAt]!)!
    const start = seconds(match[1]!, match[2]!, match[3]!, match[4]!)
    const end = seconds(match[5]!, match[6]!, match[7]!, match[8]!)
    if (start === null || end === null) {
      throw fail(timingLine, '时间不合法，分和秒要在 0 到 59 之间')
    }
    if (end <= start) {
      throw fail(timingLine, '结束时间必须大于开始时间')
    }
    timings += 1

    const body = block.slice(timingAt + 1).map(plainText).filter(Boolean).join(' ')
    if (!body) {
      skipped += 1
      continue
    }
    result.push({
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      text: body,
    })
  }

  if (!timings && text.trim()) {
    throw fail(1, '找不到时间轴，可能不是 srt 文件')
  }
  return { lines: result, skipped }
}
