// 角色页上 RVC 训练的显示规则：RVC 不要求校对，有可用的切片就能训练；训练中显示在摘要和角色列表里。
import { describe, expect, it } from 'vitest'
import type { Dataset, RvcTraining } from '@cyrano/shared'
import { rvcTrainingBlocker, rvcTrainingReport, rvcTrainingStatusPart } from '../../src/client/view'

const dataset = (patch: Partial<Dataset> = {}): Dataset => ({
  id: 1,
  characterId: 1,
  language: 'zh',
  status: 'idle',
  version: '1.0.0',
  updatedAt: '',
  taskId: null,
  presliced: false,
  materialCount: 1,
  pendingMaterialCount: 0,
  sliceCount: 4,
  keptSliceCount: 4,
  flaggedSliceCount: 0,
  reRecognizeSliceCount: 0,
  unreviewedCount: 4,
  totalDuration: 30,
  createdAt: '',
  ...patch,
})

const training = (status: RvcTraining['status']): RvcTraining => ({ id: 1, status, taskId: 1 }) as RvcTraining

describe('rvcTrainingBlocker：为什么现在不能训练', () => {
  it('有可用的切片就能训练，没校对也行', () => {
    expect(rvcTrainingBlocker(dataset())).toBeNull()
  })

  it('没有数据集、没有可用的切片、正在清洗', () => {
    expect(rvcTrainingBlocker(null)).toBe('没有数据集')
    expect(rvcTrainingBlocker(dataset({ keptSliceCount: 0 }))).toBe('清洗完成后可训练')
    expect(rvcTrainingBlocker(dataset({ status: 'preprocessing' }))).toBe('正在清洗，清洗完再训练')
  })
})

describe('训练中的报告', () => {
  it('有训练在跑：进行中且在忙；否则没什么要说的', () => {
    expect(rvcTrainingReport([training('running')])).toEqual({ state: 'active', busy: true, summary: '训练中 1 个' })
    expect(rvcTrainingReport([training('succeeded'), training('failed')])).toBeNull()
    expect(rvcTrainingStatusPart([training('queued')])).toBe('训练中')
    expect(rvcTrainingStatusPart([])).toBeNull()
  })
})
