// 配音页用的纯逻辑和显示文字，与界面分开，方便单独测。
import { ApiError } from '@cyrano/client-util'
import type { DubbingTimelineEntry } from '@cyrano/shared'

export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/** 界面上的时间：1:02.3。 */
export function clockTime(seconds: number): string {
  const total = Math.max(0, seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const tail = rest.toFixed(1).padStart(4, '0')
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`
}

/** 在同一次浏览里跳地址，不刷新页面；外壳和页面都监听 popstate，跳完自己跟着换。 */
export function navigateTo(path: string): void {
  window.history.pushState(null, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/** 时间轴上一句的位置和宽度，百分比。时长不合法时给一个最小宽度，仍然看得到。 */
export function barStyle(entry: Pick<DubbingTimelineEntry, 'start' | 'end'>, duration: number): { left: string; width: string } {
  if (!(duration > 0)) return { left: '0%', width: '100%' }
  const left = Math.min(100, Math.max(0, (entry.start / duration) * 100))
  const width = Math.min(100 - left, Math.max(0.3, ((entry.end - entry.start) / duration) * 100))
  return { left: `${left}%`, width: `${Math.max(0.3, width)}%` }
}

/** 拖动时间轴后新的开始时间，保留三位小数。 */
export function draggedStart(start: number, deltaPx: number, widthPx: number, duration: number): number {
  if (!(widthPx > 0) || !(duration > 0)) return start
  return Math.max(0, Math.round((start + (deltaPx / widthPx) * duration) * 1000) / 1000)
}

/** 文件大小，给导出结果用。 */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
