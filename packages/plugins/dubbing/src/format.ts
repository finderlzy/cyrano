// 配音用到的文字格式：srt 时间、srt 文件、界面上的时间说法。都是纯函数。
import type { DubbingLine } from '@cyrano/shared'

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0')
}

/** 秒换成 srt 的时间写法：00:01:02,345。 */
export function srtTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds * 1000))
  const hours = Math.floor(total / 3_600_000)
  const minutes = Math.floor((total % 3_600_000) / 60_000)
  const rest = total % 60_000
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(Math.floor(rest / 1000), 2)},${pad(rest % 1000, 3)}`
}

/** 按台词表当前的时间和文字生成 srt。文字里的换行并成一行，免得一行字幕被拆开。 */
export function toSrt(lines: Pick<DubbingLine, 'start' | 'end' | 'text'>[]): string {
  const sorted = [...lines].sort((a, b) => a.start - b.start)
  return sorted
    .map((line, index) => {
      const end = Math.max(line.end, line.start + 0.001)
      const text = line.text.replace(/\s*\n+\s*/g, ' ').trim()
      return `${index + 1}\n${srtTime(line.start)} --> ${srtTime(end)}\n${text}\n`
    })
    .join('\n')
}

/** 界面上的时间：1:02.3，超过一小时是 1:02:03.4。 */
export function clockTime(seconds: number): string {
  const total = Math.max(0, seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const tail = rest.toFixed(1).padStart(4, '0')
  return hours ? `${hours}:${pad(minutes, 2)}:${tail}` : `${minutes}:${tail}`
}
