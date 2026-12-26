// 角色页上 GSV 训练的显示规则，对着 docs/ui.md 第 3 节：
// 清洗校对完成后才能训练；正在训练的模型作为表里一行，训练中显示在摘要和角色列表里。
import { describe, expect, it } from 'vitest'
import type { Dataset, Training } from '@cyrano/shared'
import { trainingBlockReport, trainingBlocker, trainingStatusPart } from '../../src/client/view'

const dataset = (patch: Partial<Dataset> = {}): Dataset => ({
  id: 1,
  characterId: 1,
  language: 'zh',
  status: 'idle',
  version: '1.1.0',
  updatedAt: '',
  taskId: null,
  presliced: false,
  materialCount: 1,
  pendingMaterialCount: 0,
  sliceCount: 4,
  keptSliceCount: 4,
  flaggedSliceCount: 0,
  reRecognizeSliceCount: 0,
  unreviewedCount: 0,
  totalDuration: 30,
  createdAt: '',
  ...patch,
})

const training = (status: Training['status']): Training =>
  ({ id: 1, characterId: 1, modelName: 'x', status, taskId: 1, modelId: null }) as Training

describe('trainingBlocker：为什么现在不能训练', () => {
  it('校对完、有可用的切片、数据集不在清洗：可以训练，没有原因', () => {
    expect(trainingBlocker(dataset())).toBeNull()
  })

  it('没有数据集（数据集插件没开）', () => {
    expect(trainingBlocker(null)).toBe('没有数据集')
  })

  it('没有可用的切片', () => {
    expect(trainingBlocker(dataset({ keptSliceCount: 0, sliceCount: 0 }))).toBe('清洗校对完成后可训练')
  })

  it('还有切片没校对：说明差几条', () => {
    expect(trainingBlocker(dataset({ unreviewedCount: 3 }))).toBe('还有 3 条切片没校对')
  })

  it('正在清洗', () => {
    expect(trainingBlocker(dataset({ status: 'preprocessing' }))).toBe('正在清洗，清洗完再训练')
  })
})

describe('trainingBlockReport：训练在模型这一步里的报告', () => {
  it('有训练排队或在跑：进行中且在忙，摘要写几个训练中', () => {
    expect(trainingBlockReport([training('running'), training('queued'), training('succeeded')])).toEqual({
      state: 'active',
      busy: true,
      summary: '训练中 2 个',
    })
  })

  it('没有在跑的（只有成功、失败、取消的）：没什么要说的', () => {
    expect(trainingBlockReport([training('succeeded'), training('failed'), training('cancelled')])).toBeNull()
    expect(trainingBlockReport([])).toBeNull()
  })
})

describe('trainingStatusPart：角色列表里的小状态', () => {
  it('有训练在跑写“训练中”，没有就没有', () => {
    expect(trainingStatusPart([training('running')])).toBe('训练中')
    expect(trainingStatusPart([training('failed')])).toBeNull()
  })
})
