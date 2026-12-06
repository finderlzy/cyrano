import { describe, expect, it } from 'vitest'
import { markOverlaps, resolveLineState, staleLabel, type LineStateInput } from '../../src/state'

const base: LineStateInput = {
  voice: null,
  sourceId: 'gsv',
  hasAudio: true,
  audioMissing: false,
  audioDuration: 2,
  text: '你好',
  synthText: '你好',
  synthSource: 'gsv',
  synthModelId: 1,
  synthReferenceId: 2,
  modelId: 1,
  referenceId: 2,
  taskActive: false,
  synthesizeReason: null,
}

describe('台词的过期判断', () => {
  it('合成时的文字、模型、参考音频都没变，就是可导出', () => {
    expect(resolveLineState(base)).toEqual({ state: 'ready', reason: null })
  })

  it('文字变了算过期', () => {
    expect(resolveLineState({ ...base, text: '你好呀' }).state).toBe('stale')
  })

  it('换了模型或参考音频算过期', () => {
    expect(resolveLineState({ ...base, modelId: 3 }).state).toBe('stale')
    expect(resolveLineState({ ...base, referenceId: null }).state).toBe('stale')
  })

  it('还没合成是 pending；文件不在了也回到 pending', () => {
    expect(resolveLineState({ ...base, hasAudio: false, audioDuration: null }).state).toBe('pending')
    expect(resolveLineState({ ...base, hasAudio: false, audioMissing: true }).state).toBe('missing')
    expect(resolveLineState({ ...base, hasAudio: false, audioMissing: true }).reason).toContain('音频文件')
  })

  it('已经生成且没变过的音频，即使模型没了或来源插件关了，也还能导出，只是不能重新合成', () => {
    expect(resolveLineState({ ...base, synthesizeReason: '模型已经不在了' })).toEqual({
      state: 'ready',
      reason: '模型已经不在了',
    })
    expect(resolveLineState({ ...base, sourceId: null, synthesizeReason: '没有可用的声音来源插件' })).toEqual({
      state: 'ready',
      reason: '没有可用的声音来源插件',
    })
  })

  it('还没生成又缺少模型或来源，才是 missing', () => {
    expect(resolveLineState({ ...base, hasAudio: false, synthesizeReason: '模型已经不在了' })).toEqual({
      state: 'missing',
      reason: '模型已经不在了',
    })
    expect(resolveLineState({ ...base, hasAudio: false, sourceId: null, synthesizeReason: '没有可用的声音来源插件' })).toEqual({
      state: 'missing',
      reason: '没有可用的声音来源插件',
    })
  })

  it('正在合成时先显示合成中；静音不参与', () => {
    expect(resolveLineState({ ...base, taskActive: true }).state).toBe('synthesizing')
    expect(resolveLineState({ ...base, voice: 'silent' })).toEqual({ state: 'silent', reason: null })
  })
})

describe('过期的原因', () => {
  it('改了文字', () => {
    const result = resolveLineState({ ...base, text: '你好呀' })
    expect(result.staleReasons).toEqual(['text'])
    expect(staleLabel(result.staleReasons!)).toBe('改了文字')
  })

  it('换了声音：来源和合成时的不同', () => {
    const result = resolveLineState({ ...base, sourceId: 'other' })
    expect(result.staleReasons).toEqual(['voice'])
    expect(staleLabel(result.staleReasons!)).toBe('换了声音')
  })

  it('换了模型、换了参考音频，可以同时有几项，用顿号连起来', () => {
    const result = resolveLineState({ ...base, text: '你好呀', modelId: 3, referenceId: 9 })
    expect(result.staleReasons).toEqual(['text', 'model', 'reference'])
    expect(staleLabel(result.staleReasons!)).toBe('改了文字、换了模型、换了参考音频')
  })

  it('声音来源换了：模型和参考音频不在同一类里比，只说换了声音', () => {
    const result = resolveLineState({ ...base, sourceId: 'rvc', modelId: 9, referenceId: 4 })
    expect(result.staleReasons).toEqual(['voice'])
  })

  it('整条音轨变声的句子，参考音频一栏是变声设置的修订号：变了说换了变声设置', () => {
    const result = resolveLineState({ ...base, track: true, referenceId: 3 })
    expect(result.staleReasons).toEqual(['conversion'])
    expect(staleLabel(result.staleReasons!)).toBe('换了变声设置')
  })

  it('没过期时原因是空的；原因写进 reason 供界面直接显示', () => {
    expect(resolveLineState(base).staleReasons).toBeUndefined()
    expect(resolveLineState({ ...base, text: '你好呀' }).reason).toBe('需要重新生成：改了文字')
  })
})

describe('重叠判断', () => {
  it('音频超出自己的时间段、盖到下一句时，标前一句', () => {
    const result = markOverlaps([
      { id: 1, index: 0, start: 0, end: 1, audioDuration: 2 },
      { id: 2, index: 1, start: 1.5, end: 2.5, audioDuration: 0.5 },
      { id: 3, index: 2, start: 3, end: 4, audioDuration: 0.5 },
    ])
    expect([...result]).toEqual([[1, true], [2, false], [3, false]])
  })

  it('刚好接上下句开始不算重叠；没有音频时用结束时间算', () => {
    const result = markOverlaps([
      { id: 1, index: 0, start: 0, end: 1, audioDuration: 1 },
      { id: 2, index: 1, start: 1, end: 3, audioDuration: null },
      { id: 3, index: 2, start: 2.5, end: 3.5, audioDuration: null },
    ])
    expect(result.get(1)).toBe(false)
    expect(result.get(2)).toBe(true)
  })

  it('按开始时间排，不按数组顺序', () => {
    const result = markOverlaps([
      { id: 2, index: 1, start: 5, end: 6, audioDuration: null },
      { id: 1, index: 0, start: 0, end: 6, audioDuration: null },
    ])
    expect(result.get(1)).toBe(true)
    expect(result.get(2)).toBe(false)
  })
})
