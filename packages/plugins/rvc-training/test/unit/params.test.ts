// RVC 训练参数校验的单元测试。
import { describe, expect, it } from 'vitest'
import { parseParams } from '../../src/params'

describe('RVC training parameters', () => {
  it('fills defaults and accepts supported pitch methods', () => {
    expect(parseParams(undefined)).toEqual({ epochs: 200, batchSize: 4, pitchMethod: 'rmvpe' })
    expect(parseParams({ epochs: 2, batchSize: 1, pitchMethod: 'harvest' })).toEqual({
      epochs: 2,
      batchSize: 1,
      pitchMethod: 'harvest',
    })
  })

  it('rejects unknown keys, wrong types, out-of-range values and unsupported methods', () => {
    expect(() => parseParams({ threads: 2 })).toThrowError(expect.objectContaining({ code: 'unknown_parameter' }))
    expect(() => parseParams({ epochs: '2' })).toThrowError(expect.objectContaining({ status: 400 }))
    expect(() => parseParams({ batchSize: 33 })).toThrowError(expect.objectContaining({ code: 'invalid_parameter' }))
    expect(() => parseParams({ pitchMethod: 'pm' })).toThrowError(expect.objectContaining({ code: 'invalid_parameter' }))
  })
})
