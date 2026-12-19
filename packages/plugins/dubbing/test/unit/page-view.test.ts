// 配音页的纯逻辑：状态标记、出声方式标记、材料图标、正在念哪一句、时间轴上重叠的段、合成进度、导出按钮。
import { describe, expect, it } from 'vitest'
import type { DubbingLine, Task } from '@cyrano/shared'
import {
  defaultProjectTitle,
  dubExtent,
  exportButtons,
  lineAt,
  lineStatus,
  materialIcon,
  overlapSegments,
  regenerateLabel,
  sortProjects,
  synthesisProgress,
  voiceMarkKind,
} from '../../src/client/page-view'

const line = (patch: Partial<DubbingLine>): DubbingLine =>
  ({
    id: 1,
    index: 0,
    start: 0,
    end: 2,
    state: 'pending',
    staleLabel: null,
    unavailableReason: null,
    warning: null,
    error: null,
    audioDuration: null,
    needsRegenerate: false,
    ...patch,
  }) as DubbingLine

describe('状态标记', () => {
  it('已过期叫“需要重新生成”，原因写在旁边', () => {
    expect(lineStatus(line({ state: 'stale', staleLabel: '改了文字' }))).toEqual({
      label: '需要重新生成',
      tone: 'warn',
      reason: '改了文字',
    })
  })
  it('各状态的叫法和颜色', () => {
    expect(lineStatus(line({ state: 'ready' }))).toMatchObject({ label: '已生成', tone: 'ok' })
    expect(lineStatus(line({ state: 'pending' }))).toMatchObject({ label: '未生成', tone: 'plain' })
    expect(lineStatus(line({ state: 'synthesizing' }))).toMatchObject({ label: '生成中', tone: 'info' })
    expect(lineStatus(line({ state: 'silent' }))).toMatchObject({ label: '无需生成', tone: 'plain' })
    expect(lineStatus(line({ state: 'missing', unavailableReason: '还没有选择模型' }))).toEqual({
      label: '不能生成',
      tone: 'danger',
      reason: '还没有选择模型',
    })
  })
  it('上次合成出错的句子显示“出错”和原因，压过别的状态', () => {
    expect(lineStatus(line({ state: 'pending', error: '合成超时' }))).toEqual({ label: '出错', tone: 'danger', reason: '合成超时' })
  })
  it('生成好了但看着不对：还是“已生成”，颜色变成提醒，原因写在旁边', () => {
    expect(lineStatus(line({ state: 'ready', warning: '生成的音频偏短，可能没念完' }))).toEqual({
      label: '已生成',
      tone: 'warn',
      reason: '生成的音频偏短，可能没念完',
    })
  })
})

describe('标记和图标', () => {
  it('出声方式换成小标记的种类', () => {
    expect(voiceMarkKind('convert')).toBe('conversion')
    expect(voiceMarkKind('tts')).toBe('tts')
    expect(voiceMarkKind('silent')).toBe('mute')
  })
  it('工程列表只分视频、音频、文稿三种图标', () => {
    expect(materialIcon('video-voice')).toBe('video')
    expect(materialIcon('video-subtitle')).toBe('video')
    expect(materialIcon('audio')).toBe('audio')
    expect(materialIcon('script')).toBe('script')
  })
  it('主按钮写生成剩下的几句', () => {
    expect(regenerateLabel(3)).toBe('生成剩下的 3 句')
  })
  it('工程列表按修改时间排，没有最近打开的数据', () => {
    const projects = [
      { id: 1, updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 2, updatedAt: '2026-01-03T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 3, updatedAt: '2026-01-02T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' },
    ]
    expect(sortProjects(projects).map((item) => item.id)).toEqual([2, 3, 1])
  })
  it('名字留空时用文件名、文稿第一行，实在没有就用未命名配音', () => {
    expect(defaultProjectTitle({ fileName: '第一集.mp4' })).toBe('第一集')
    expect(defaultProjectTitle({ fileName: '录音.wav' })).toBe('录音')
    expect(defaultProjectTitle({ text: '\n清晨的雨还没有停。\n第二句' })).toBe('清晨的雨还没有停。')
    expect(defaultProjectTitle({ text: '一'.repeat(30) })).toBe(`${'一'.repeat(20)}…`)
    expect(defaultProjectTitle({})).toBe('未命名配音')
  })
})

describe('播放位置', () => {
  const lines = [line({ id: 1, start: 0, end: 2 }), line({ id: 2, start: 3, end: 5 }), line({ id: 3, start: 5, end: 6 })]
  it('正在念的是开始时间不晚于现在、结束时间还没到的那一句', () => {
    expect(lineAt(lines, 1)).toBe(1)
    expect(lineAt(lines, 3)).toBe(2)
    expect(lineAt(lines, 5)).toBe(3)
  })
  it('句子之间的空档和结束之后没有正在念的', () => {
    expect(lineAt(lines, 2.5)).toBeNull()
    expect(lineAt(lines, 9)).toBeNull()
  })
})

describe('时间轴上的重叠', () => {
  it('配音的结束取音频的实际长度，还没有音频就取台词的结束', () => {
    expect(dubExtent(line({ start: 1, end: 3, audioDuration: 4 }))).toEqual({ start: 1, end: 5 })
    expect(dubExtent(line({ start: 1, end: 3 }))).toEqual({ start: 1, end: 3 })
  })
  it('后面一句开始前前面一句还没念完，重叠的那一段从后一句的开始到前一句的结束', () => {
    const lines = [
      line({ id: 1, start: 0, end: 2, audioDuration: 3.5 }),
      line({ id: 2, start: 2.5, end: 4 }),
      line({ id: 3, start: 6, end: 7 }),
    ]
    expect(overlapSegments(lines)).toEqual([{ lineId: 1, nextLineId: 2, start: 2.5, end: 3.5 }])
  })
  it('没有重叠就没有段；乱序的句子先按开始时间排', () => {
    expect(overlapSegments([line({ id: 2, start: 5, end: 6 }), line({ id: 1, start: 0, end: 1 })])).toEqual([])
  })
})

describe('合成进度', () => {
  const task = (steps: Array<{ id: string; completed: number | null; total: number | null }>): Task =>
    ({ steps: steps.map((step) => ({ name: step.id, status: 'running', progress: null, ...step })) }) as unknown as Task
  it('取按条数报告的那一步：已完成几句、共几句', () => {
    expect(synthesisProgress(task([{ id: 'convert', completed: null, total: null }, { id: 'synthesize', completed: 42, total: 180 }]))).toEqual({
      completed: 42,
      total: 180,
      percent: 23,
    })
  })
  it('没有按条数的步骤就没有', () => {
    expect(synthesisProgress(task([{ id: 'convert', completed: null, total: null }]))).toBeNull()
  })
})

describe('导出按钮', () => {
  it('有视频：主按钮导出成片，次要是音轨和字幕；没有视频：主按钮导出音频', () => {
    expect(exportButtons(['video', 'audio', 'subtitle'])).toEqual({
      primary: { kind: 'video', label: '导出成片' },
      secondary: [
        { kind: 'audio', label: '只导出音轨' },
        { kind: 'subtitle', label: '只导出字幕' },
      ],
    })
    expect(exportButtons(['audio', 'subtitle'])).toEqual({
      primary: { kind: 'audio', label: '导出音频' },
      secondary: [{ kind: 'subtitle', label: '导出字幕' }],
    })
  })
})
