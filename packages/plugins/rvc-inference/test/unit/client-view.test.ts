// 角色页上试变声的显示规则：变调的来源说明、默认选哪个模型、变调框下面的提示。
import { describe, expect, it } from 'vitest'
import type { RvcInference } from '@cyrano/shared'
import { pitchHint, pitchSummary, trialModelChoice } from '../../src/client/view'

const record = (patch: Partial<RvcInference> = {}): RvcInference => ({
  id: 1,
  characterId: 1,
  modelId: 1,
  inputName: 'a.wav',
  duration: 3,
  pitchMethod: 'rmvpe',
  pitchShiftAuto: true,
  pitchShift: 12,
  suggestedPitchShift: 12,
  inputPitchMedian: 110,
  modelPitchMedian: 220,
  taskId: 1,
  status: 'succeeded',
  createdAt: '',
  ...patch,
})

describe('pitchSummary：变调的来源说明', () => {
  it('实际用的值、建议值，以及算出建议值的两个音高中位数', () => {
    expect(pitchSummary(record())).toBe('变调 +12（自动，建议 +12；输入 110 Hz，模型 220 Hz）')
  })

  it('手填的、没有建议值的、还没量出的', () => {
    expect(pitchSummary(record({ pitchShiftAuto: false, pitchShift: -3, suggestedPitchShift: null, modelPitchMedian: null }))).toBe(
      '变调 -3（手填，无建议值；输入 110 Hz，模型 无）',
    )
    expect(pitchSummary(record({ pitchShift: null, suggestedPitchShift: null, inputPitchMedian: null }))).toContain('自动（待量出）')
  })
})

describe('pitchHint：变调框下面的提示', () => {
  it('留空且模型有音高记录：说明会自动取建议变调', () => {
    expect(pitchHint('', 220)).toContain('220 Hz')
  })

  it('留空且模型没有音高记录（导入的）：按 0，建议手填', () => {
    expect(pitchHint('', null)).toContain('没有建议值')
  })

  it('填了：按填的', () => {
    expect(pitchHint('5', 220)).toContain('按填的变调 5')
  })
})

describe('trialModelChoice：试变声用哪个模型', () => {
  const models = [{ id: 3, isDefault: false }, { id: 5, isDefault: true }]
  it('点了试听的那个优先，其次默认，再其次第一个', () => {
    expect(trialModelChoice(models, 3)).toBe(3)
    expect(trialModelChoice(models, null)).toBe(5)
    expect(trialModelChoice([{ id: 4, isDefault: false }], null)).toBe(4)
    expect(trialModelChoice([], null)).toBeNull()
  })
})
