// 角色页上素材和清洗校对两步的显示规则，对着 docs/ui.md 第 3 节：
// 素材收成一行摘要（“3 段，共 42 分钟”）；清洗校对显示各步状态，出错时说清是哪一步。
import { describe, expect, it } from 'vitest'
import type { Dataset, PreprocessStep, Task } from '@cyrano/shared'
import {
  canSkipStep,
  canUseDirectly,
  cleanReport,
  cleanStatusPart,
  formatDuration,
  importFileType,
  materialReport,
  resumeStep,
  stepCardStates,
} from '../../src/client/view'

const dataset = (patch: Partial<Dataset> = {}): Dataset => ({
  id: 1,
  characterId: 1,
  language: 'ja',
  status: 'idle',
  version: '1.0.0',
  updatedAt: '2026-01-01T00:00:00Z',
  taskId: null,
  materialCount: 0,
  pendingMaterialCount: 0,
  sliceCount: 0,
  keptSliceCount: 0,
  flaggedSliceCount: 0,
  reRecognizeSliceCount: 0,
  unreviewedCount: 0,
  totalDuration: 0,
  createdAt: '2026-01-01T00:00:00Z',
  ...patch,
})

const task = (status: Task['status'], steps: Array<[string, Task['steps'][number]['status']]>, message?: string): Task => ({
  id: 7,
  type: 'preprocess',
  status,
  position: null,
  steps: steps.map(([id, state]) => ({ id, name: id, status: state, progress: null, completed: null, total: null })),
  error: message ? { code: 'task_failed', message, details: {} } : null,
  target: { type: 'dataset', id: 1 },
  belongsTo: { type: 'character', id: 1 },
  createdAt: '',
  startedAt: null,
  finishedAt: null,
})

const pipeline: PreprocessStep[] = ['separate', 'dereverb', 'slice', 'asr'].map((id, order) => ({
  id,
  title: id,
  description: '',
  order,
  skippable: id === 'dereverb',
  plugin: id,
}))

describe('formatDuration：时长的说法', () => {
  it('不到一分钟写秒，不到一小时写分钟，其余写小时和分钟', () => {
    expect(formatDuration(35)).toBe('35 秒')
    expect(formatDuration(42 * 60 + 10)).toBe('42 分钟')
    expect(formatDuration(3600)).toBe('1 小时')
    expect(formatDuration(72 * 60)).toBe('1 小时 12 分钟')
    expect(formatDuration(0)).toBe('0 秒')
  })
})

describe('materialReport：素材这一步', () => {
  it('没有素材：进行中（当前就该上传）', () => {
    expect(materialReport(0, 0)).toEqual({ state: 'active', summary: undefined })
  })

  it('有素材：已完成，摘要写几段共多长', () => {
    expect(materialReport(3, 42 * 60)).toEqual({ state: 'done', summary: '3 段，共 42 分钟' })
  })
})

describe('cleanReport：清洗校对这一步', () => {
  it('没有素材：还不能做，前提是先上传素材', () => {
    expect(cleanReport(dataset(), undefined)).toMatchObject({ state: 'blocked', hint: '先上传素材' })
  })

  it('有没清洗的素材、没有出错：进行中，摘要说还有几份没清洗', () => {
    const report = cleanReport(dataset({ materialCount: 2, pendingMaterialCount: 2 }), undefined)
    expect(report).toMatchObject({ state: 'active', summary: '2 份素材还没清洗' })
    expect(report.busy).toBeFalsy()
  })

  it('清洗在跑：进行中且在忙', () => {
    const report = cleanReport(dataset({ materialCount: 1, pendingMaterialCount: 1, status: 'preprocessing', taskId: 7 }), task('running', []))
    expect(report).toMatchObject({ state: 'active', busy: true, summary: '清洗中' })
  })

  it('最近一次清洗失败、素材还没清洗：出错', () => {
    const report = cleanReport(dataset({ materialCount: 1, pendingMaterialCount: 1, taskId: 7 }), task('failed', [['separate', 'done'], ['dereverb', 'failed']], '去混响出错'))
    expect(report).toMatchObject({ state: 'error', summary: '清洗出错' })
  })

  it('清洗被取消：不算出错，回到可以重新开始', () => {
    const report = cleanReport(dataset({ materialCount: 1, pendingMaterialCount: 1, taskId: 7 }), task('cancelled', []))
    expect(report).toMatchObject({ state: 'active', summary: '清洗已取消，还有 1 份素材没清洗' })
  })

  it('清洗好了、还有切片没校对：进行中，摘要说几条没校对；切片已经有了，后面的模型这一步可以开始（变声不要求校对）', () => {
    const report = cleanReport(dataset({ materialCount: 1, sliceCount: 10, keptSliceCount: 9, unreviewedCount: 4 }), task('succeeded', []))
    expect(report).toMatchObject({ state: 'active', summary: '9 条切片，4 条没校对', ready: true })
  })

  it('还没有切片、清洗在跑：没有就绪标记', () => {
    expect(cleanReport(dataset({ materialCount: 1, pendingMaterialCount: 1 }), undefined).ready).toBeFalsy()
    const running = cleanReport(
      dataset({ materialCount: 1, sliceCount: 3, keptSliceCount: 3, unreviewedCount: 3, status: 'preprocessing', taskId: 7 }),
      task('running', []),
    )
    expect(running.ready).toBeFalsy()
  })

  it('导入的音频识别出错（它们不算等着清洗的素材）：同样是出错', () => {
    const report = cleanReport(dataset({ materialCount: 1, pendingMaterialCount: 0, taskId: 7 }), task('failed', [['asr', 'failed']], '识别在 a.wav 出错'))
    expect(report).toMatchObject({ state: 'error', summary: '清洗出错' })
  })

  it('全校对完：已完成，摘要写切片数和已校对数', () => {
    const report = cleanReport(dataset({ materialCount: 1, sliceCount: 386, keptSliceCount: 380, unreviewedCount: 0 }), task('succeeded', []))
    expect(report).toMatchObject({ state: 'done', summary: '清洗完成：386 条切片，已校对 380 条' })
  })

  it('切片都被剔除了：进行中，提示没有可用的切片', () => {
    const report = cleanReport(dataset({ materialCount: 1, sliceCount: 5, keptSliceCount: 0 }), task('succeeded', []))
    expect(report).toMatchObject({ state: 'active', summary: '没有可用的切片' })
  })
})

describe('stepCardStates：去背景音、去混响、切片、识别各步的状态', () => {
  const states = (steps: PreprocessStep[], d: Dataset, t?: Task) => stepCardStates(steps, d, t).map((item) => `${item.id}:${item.state}`)

  it('还没清洗过：都是未开始', () => {
    expect(states(pipeline, dataset({ materialCount: 1, pendingMaterialCount: 1 }))).toEqual([
      'separate:pending',
      'dereverb:pending',
      'slice:pending',
      'asr:pending',
    ])
  })

  it('清洗在跑：按任务里各步的状态，任务里没有的（跳过的）标已跳过', () => {
    const t = task('running', [['separate', 'done'], ['slice', 'running'], ['asr', 'pending']])
    expect(states(pipeline, dataset({ status: 'preprocessing', taskId: 7, pendingMaterialCount: 1, materialCount: 1 }), t)).toEqual([
      'separate:done',
      'dereverb:skipped',
      'slice:running',
      'asr:pending',
    ])
  })

  it('出错：失败的那步标失败，后面的未开始', () => {
    const t = task('failed', [['separate', 'done'], ['dereverb', 'failed'], ['slice', 'pending'], ['asr', 'pending']], '出错')
    expect(states(pipeline, dataset({ pendingMaterialCount: 1, materialCount: 1, taskId: 7 }), t)).toEqual([
      'separate:done',
      'dereverb:failed',
      'slice:pending',
      'asr:pending',
    ])
  })

  it('清洗成功且没有新素材：都是完成', () => {
    const t = task('succeeded', pipeline.map((step) => [step.id, 'done'] as [string, 'done']))
    expect(states(pipeline, dataset({ materialCount: 1, taskId: 7, sliceCount: 3, keptSliceCount: 3 }), t)).toEqual([
      'separate:done',
      'dereverb:done',
      'slice:done',
      'asr:done',
    ])
  })

  it('清洗成功之后又传了新素材：下一轮都是未开始', () => {
    const t = task('succeeded', pipeline.map((step) => [step.id, 'done'] as [string, 'done']))
    expect(states(pipeline, dataset({ materialCount: 2, pendingMaterialCount: 1, taskId: 7 }), t)).toEqual([
      'separate:pending',
      'dereverb:pending',
      'slice:pending',
      'asr:pending',
    ])
  })
})

describe('cleanStatusPart：角色列表里的小状态', () => {
  it('出错写“清洗出错”，在跑写“清洗中”，其余没有', () => {
    expect(cleanStatusPart({ state: 'error' })).toBe('清洗出错')
    expect(cleanStatusPart({ state: 'active', busy: true })).toBe('清洗中')
    expect(cleanStatusPart({ state: 'active' })).toBeNull()
    expect(cleanStatusPart({ state: 'done' })).toBeNull()
  })
})

describe('resumeStep：出错后从哪一步继续', () => {
  it('失败的那一步；取消的是没做完的第一步', () => {
    const failed = task('failed', [['separate', 'done'], ['dereverb', 'failed'], ['slice', 'pending']])
    expect(resumeStep(failed)).toMatchObject({ id: 'dereverb' })
    const cancelled = task('cancelled', [['separate', 'done'], ['dereverb', 'pending'], ['slice', 'pending']])
    expect(resumeStep(cancelled)).toMatchObject({ id: 'dereverb' })
  })

  it('没有任务、任务没失败或取消、步骤都做完了：没有', () => {
    expect(resumeStep(undefined)).toBeNull()
    expect(resumeStep(task('running', [['separate', 'running']]))).toBeNull()
    expect(resumeStep(task('succeeded', [['separate', 'done']]))).toBeNull()
  })
})

describe('canSkipStep：只有可跳过的步骤才给“跳过这一步”，任务里最后一步不行', () => {
  const failed = task('failed', [['separate', 'done'], ['dereverb', 'failed'], ['slice', 'pending'], ['asr', 'pending']])

  it('去混响可以，去背景音、切片、识别不行', () => {
    expect(canSkipStep(failed, pipeline, 'dereverb')).toBe(true)
    for (const id of ['separate', 'slice', 'asr']) expect(canSkipStep(failed, pipeline, id)).toBe(false)
  })

  it('可跳过的步骤正好是任务里最后一步：不行', () => {
    const last = task('failed', [['separate', 'done'], ['dereverb', 'failed']])
    expect(canSkipStep(last, pipeline, 'dereverb')).toBe(false)
  })

  it('不认识的步骤：不行', () => {
    expect(canSkipStep(failed, pipeline, 'nope')).toBe(false)
  })
})

describe('importFileType：导入清单里“类型”一栏', () => {
  it('按扩展名写成音频格式，认不出的写扩展名或“音频”', () => {
    expect(importFileType('a.wav')).toBe('WAV 音频')
    expect(importFileType('b.MP3')).toBe('MP3 音频')
    expect(importFileType('c.flac')).toBe('FLAC 音频')
    expect(importFileType('noext')).toBe('音频')
  })
})

describe('canUseDirectly：清洗步骤里“不清洗，直接用这些素材”什么时候给', () => {
  it('有没清洗的素材、且没在清洗：给', () => {
    expect(canUseDirectly(dataset({ materialCount: 2, pendingMaterialCount: 2 }))).toBe(true)
    expect(canUseDirectly(dataset({ materialCount: 2, pendingMaterialCount: 1, sliceCount: 3 }))).toBe(true)
  })

  it('没有素材、素材都已清洗、正在清洗：不给', () => {
    expect(canUseDirectly(dataset())).toBe(false)
    expect(canUseDirectly(dataset({ materialCount: 2, pendingMaterialCount: 0 }))).toBe(false)
    expect(canUseDirectly(dataset({ materialCount: 2, pendingMaterialCount: 2, status: 'preprocessing' }))).toBe(false)
  })
})
