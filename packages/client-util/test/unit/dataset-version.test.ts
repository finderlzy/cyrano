import { describe, expect, it } from 'vitest'
import { datasetVersionNote, isDatasetVersionStale } from '../../src/dataset-version'

describe('模型基于的数据集版本的显示', () => {
  it('数据集又改过：标出“基于 x.y.z，当前 a.b.c”', () => {
    expect(datasetVersionNote('1.0.0', '1.1.0')).toBe('基于 1.0.0，当前 1.1.0')
    expect(isDatasetVersionStale('1.0.0', '1.1.0')).toBe(true)
  })

  it('版本一样：只标基于的版本，不提醒', () => {
    expect(datasetVersionNote('1.1.0', '1.1.0')).toBe('基于 1.1.0')
    expect(isDatasetVersionStale('1.1.0', '1.1.0')).toBe(false)
  })

  it('不知道当前版本（数据集插件没开）：只标基于的版本', () => {
    expect(datasetVersionNote('1.1.0', null)).toBe('基于 1.1.0')
    expect(datasetVersionNote('1.1.0', undefined)).toBe('基于 1.1.0')
    expect(isDatasetVersionStale('1.1.0', null)).toBe(false)
  })

  it('导入的模型没有基于的版本：什么也不显示', () => {
    expect(datasetVersionNote(null, '2.0.0')).toBe('')
    expect(isDatasetVersionStale(null, '2.0.0')).toBe(false)
  })
})
