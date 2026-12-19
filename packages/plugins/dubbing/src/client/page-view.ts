// 配音页的纯逻辑：状态标记、材料图标、列表排序、名字补全、正在念哪一句、时间轴重叠、合成进度、导出按钮。
// 与界面分开，方便单独测；时间、大小的写法在 view.ts。
import type { VoiceMarkKind } from '@cyrano/client-util'
import type { DubbingExportKind, DubbingLine, DubbingMaterial, DubbingProject, Task, VoiceCategory } from '@cyrano/shared'

export type Tone = 'ok' | 'warn' | 'info' | 'danger' | 'plain'

/** 台词表里一句的状态标记：叫法、颜色，以及写在旁边的原因。 */
export interface LineStatus {
  label: string
  tone: Tone
  reason: string | null
}

// 沿用六种状态，界面上把“已过期”叫“需要重新生成”；上次合成出错压过别的状态。
export function lineStatus(line: Pick<DubbingLine, 'state' | 'error' | 'staleLabel' | 'unavailableReason' | 'warning'>): LineStatus {
  if (line.error) return { label: '出错', tone: 'danger', reason: line.error }
  switch (line.state) {
    case 'ready':
      // 生成好了但听着可能不对，例如比按字数估的短很多：标记还是“已生成”，颜色和旁边的小字提醒一下。
      return line.warning ? { label: '已生成', tone: 'warn', reason: line.warning } : { label: '已生成', tone: 'ok', reason: null }
    case 'stale':
      return { label: '需要重新生成', tone: 'warn', reason: line.staleLabel }
    case 'synthesizing':
      return { label: '生成中', tone: 'info', reason: null }
    case 'silent':
      return { label: '无需生成', tone: 'plain', reason: null }
    case 'missing':
      return { label: '不能生成', tone: 'danger', reason: line.unavailableReason }
    default:
      return { label: '未生成', tone: 'plain', reason: null }
  }
}

const markKinds: Record<VoiceCategory, VoiceMarkKind> = { convert: 'conversion', tts: 'tts', silent: 'mute' }

export function voiceMarkKind(category: VoiceCategory): VoiceMarkKind {
  return markKinds[category]
}

/** 工程列表前面的小图标只分视频、音频、文稿。 */
export function materialIcon(material: DubbingMaterial): 'video' | 'audio' | 'script' {
  if (material === 'audio') return 'audio'
  return material === 'script' ? 'script' : 'video'
}

export function regenerateLabel(count: number): string {
  return `生成剩下的 ${count} 句`
}

/** 工程列表的顺序：改过的在前。没有“最近打开”的数据，就用修改时间，再不行用创建时间。 */
export function sortProjects<T extends Pick<DubbingProject, 'updatedAt' | 'createdAt'>>(projects: T[]): T[] {
  const time = (value: string): number => {
    const at = Date.parse(value)
    return Number.isNaN(at) ? 0 : at
  }
  return [...projects].sort((a, b) => time(b.updatedAt) - time(a.updatedAt) || time(b.createdAt) - time(a.createdAt))
}

/**
 * 名字留空时用材料定一个：视频、音频用文件名，文稿用第一行开头。
 * 后端仍然要求标题非空，所以由界面补上，不改接口含义。
 */
export function defaultProjectTitle(input: { fileName?: string | null; text?: string | null }): string {
  const file = input.fileName?.trim()
  if (file) {
    const base = file.replace(/\.[^.]+$/, '').trim()
    if (base) return base
  }
  const first = input.text
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (first) return first.length > 20 ? `${first.slice(0, 20)}…` : first
  return '未命名配音'
}

/** 播放到 time 秒时正在念的那一句的编号；在空档里或结束之后为 null。 */
export function lineAt(lines: Array<Pick<DubbingLine, 'id' | 'start' | 'end'>>, time: number): number | null {
  const hit = lines.find((line) => line.start <= time && time < line.end)
  return hit ? hit.id : null
}

/** 配音在时间轴上占的一段：从开始时间起，音频有多长就多长；还没有音频就用台词的时长。 */
export function dubExtent(line: Pick<DubbingLine, 'start' | 'end' | 'audioDuration'>): { start: number; end: number } {
  return { start: line.start, end: line.audioDuration !== null ? line.start + line.audioDuration : line.end }
}

export interface OverlapSegment {
  lineId: number
  nextLineId: number
  start: number
  end: number
}

/** 重叠的段：前一句的配音还没念完、后一句已经开始，段从后一句的开始到前一句的结束。 */
export function overlapSegments(lines: Array<Pick<DubbingLine, 'id' | 'start' | 'end' | 'audioDuration'>>): OverlapSegment[] {
  const sorted = [...lines].sort((a, b) => a.start - b.start)
  const segments: OverlapSegment[] = []
  for (let index = 0; index + 1 < sorted.length; index += 1) {
    const current = sorted[index]!
    const next = sorted[index + 1]!
    const extent = dubExtent(current)
    if (extent.end > next.start) {
      segments.push({ lineId: current.id, nextLineId: next.id, start: next.start, end: extent.end })
    }
  }
  return segments
}

/** 任务里按句数报告的那一步：已完成几句、共几句；没有这样的步骤为 null。 */
export function synthesisProgress(task: Pick<Task, 'steps'>): { completed: number; total: number; percent: number } | null {
  const step = task.steps.find((item) => item.total !== null && item.total > 0)
  if (!step || step.total === null) return null
  const completed = step.completed ?? 0
  return { completed, total: step.total, percent: Math.round((completed / step.total) * 100) }
}

export interface ExportButton {
  kind: DubbingExportKind
  label: string
}

/** 顶部的导出按钮：有画面主按钮是“导出成片”，没有是“导出音频”；其余的是次要按钮。 */
export function exportButtons(kinds: readonly DubbingExportKind[]): { primary: ExportButton; secondary: ExportButton[] } {
  const hasVideo = kinds.includes('video')
  const primary: ExportButton = hasVideo ? { kind: 'video', label: '导出成片' } : { kind: 'audio', label: '导出音频' }
  const secondary: ExportButton[] = []
  if (hasVideo) secondary.push({ kind: 'audio', label: '只导出音轨' })
  secondary.push({ kind: 'subtitle', label: hasVideo ? '只导出字幕' : '导出字幕' })
  return { primary, secondary }
}
