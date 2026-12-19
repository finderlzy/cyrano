import { describe, expect, it } from 'vitest'
import { ApiError } from '@cyrano/client-util'
import type { Slice, VoiceModel } from '@cyrano/shared'
import {
  canBeReference,
  durationLabel,
  gsvModelReport,
  languageLabel,
  messageOf,
  modelDetail,
  modelSourceLabel,
  referenceCandidates,
  referenceName,
  referenceReport,
  referenceSourceLabel,
} from '../../src/client/view'

describe('GSV 模型页面的显示文字', () => {
  it('语言用中文名', () => {
    expect(languageLabel('zh')).toBe('中文')
    expect(languageLabel('ja')).toBe('日语')
  })

  it('时长最多两位小数，不带多余的零', () => {
    expect(durationLabel(5)).toBe('5 秒')
    expect(durationLabel(12.4)).toBe('12.4 秒')
    expect(durationLabel(3.1415)).toBe('3.14 秒')
  })

  it('来源的文字', () => {
    expect(referenceSourceLabel('upload')).toBe('上传')
    expect(referenceSourceLabel('slice')).toBe('来自数据集切片')
    expect(modelSourceLabel('trained')).toBe('训练得到')
    expect(modelSourceLabel('imported')).toBe('导入')
  })

  it('接口错误直接给后端写好的文案，其他错误给它的描述', () => {
    expect(messageOf(new ApiError(422, { code: 'x', message: '参考文本不能为空', details: {} }))).toBe('参考文本不能为空')
    expect(messageOf(new Error('网络断了'))).toBe('网络断了')
    expect(messageOf('怪东西')).toBe('怪东西')
  })
})

const model = (patch: Partial<VoiceModel> = {}): VoiceModel => ({
  id: 1,
  characterId: 1,
  name: '雪乃',
  note: '',
  version: 'v2ProPlus',
  baseModel: 'v2ProPlus',
  source: 'trained',
  trainingId: 1,
  datasetVersion: '1.2.0',
  isDefault: false,
  createdAt: '2026-01-01T00:00:00Z',
  ...patch,
})

describe('模型表里名字下面的小字', () => {
  it('写模型版本和来源，有备注时带上备注', () => {
    expect(modelDetail(model())).toBe('v2ProPlus · 训练')
    expect(modelDetail(model({ version: 'v2Pro', source: 'imported', note: '外部训练' }))).toBe('v2Pro · 导入 · 外部训练')
  })
})

describe('gsvModelReport：模型这一步里 GSV 这一块的状态', () => {
  it('有模型：已完成，不依赖有没有训练', () => {
    expect(gsvModelReport(0)).toEqual({ state: 'active' })
    expect(gsvModelReport(3)).toMatchObject({ state: 'done' })
  })
})

describe('referenceReport：参考音频这一步', () => {
  it('还没登记：进行中，不要求先有模型', () => {
    expect(referenceReport(0)).toEqual({ state: 'active' })
  })

  it('已经登记了：已完成，摘要写几条', () => {
    expect(referenceReport(2)).toEqual({ state: 'done', summary: '2 条' })
  })
})

const slice = (patch: Partial<Slice> = {}): Slice => ({
  id: 1,
  datasetId: 1,
  materialId: 1,
  index: 1,
  duration: 5,
  text: '一句话',
  excluded: false,
  reviewed: true,
  hints: [],
  ...patch,
})

describe('参考音频的名字和可挑的切片', () => {
  it('名字用备注，没有备注按顺序叫参考 N', () => {
    expect(referenceName({ note: '平静' }, 0)).toBe('平静')
    expect(referenceName({ note: '  ' }, 2)).toBe('参考 3')
  })

  it('只挑已校对、没剔除、文本非空、3 到 10 秒的切片', () => {
    expect(canBeReference(slice())).toBe(true)
    expect(canBeReference(slice({ duration: 3 }))).toBe(true)
    expect(canBeReference(slice({ duration: 10 }))).toBe(true)
    expect(canBeReference(slice({ duration: 2.99 }))).toBe(false)
    expect(canBeReference(slice({ duration: 10.01 }))).toBe(false)
    expect(canBeReference(slice({ reviewed: false }))).toBe(false)
    expect(canBeReference(slice({ excluded: true }))).toBe(false)
    expect(canBeReference(slice({ text: '  ' }))).toBe(false)
  })

  it('列表里只留下能用的，顺序不变', () => {
    const list = [slice({ id: 1 }), slice({ id: 2, duration: 12 }), slice({ id: 3 })]
    expect(referenceCandidates(list).map((item) => item.id)).toEqual([1, 3])
  })
})
