// 角色页上 RVC（变声）模型表的显示规则。
import { describe, expect, it } from 'vitest'
import type { RvcModel } from '@cyrano/shared'
import { rvcModelDetail, rvcModelReport } from '../../src/client/view'

const model = (patch: Partial<RvcModel> = {}): RvcModel => ({
  id: 1,
  characterId: 1,
  name: '雪乃',
  source: 'trained',
  trainingId: 1,
  datasetVersion: '1.2.0',
  sampleRate: 40000,
  version: 2,
  params: { epochs: 200, batchSize: 4, pitchMethod: 'rmvpe' },
  epochs: 200,
  pitchMethod: 'rmvpe',
  pitchMedian: 220,
  hasIndex: false,
  isDefault: false,
  createdAt: '',
  ...patch,
})

describe('rvcModelDetail：名字下面的小字', () => {
  it('写 v2 和来源，带索引的写上', () => {
    expect(rvcModelDetail(model())).toBe('v2 · 训练')
    expect(rvcModelDetail(model({ source: 'imported', hasIndex: true }))).toBe('v2 · 导入 · 带索引')
  })
})

describe('rvcModelReport：模型这一步里 RVC 这一块的状态', () => {
  it('有模型就完成，没有就是可以做的', () => {
    expect(rvcModelReport(0)).toEqual({ state: 'active' })
    expect(rvcModelReport(2)).toEqual({ state: 'done' })
  })
})
