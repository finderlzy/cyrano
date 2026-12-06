// RVC 变调建议值与变调参数校验的单元测试。
import { describe, expect, it } from 'vitest'
import { suggestPitchShift } from '@cyrano/shared'
import { parsePitchShift } from '../../src/pitch'

describe('建议变调', () => {
  it('按音高中位数之比换成半音数并四舍五入', () => {
    expect(suggestPitchShift(380, 190)).toBe(12)
    expect(suggestPitchShift(190, 380)).toBe(-12)
    expect(suggestPitchShift(200, 200)).toBe(0)
    // 190 → 270 约 6.2 个半音。
    expect(suggestPitchShift(270, 190)).toBe(6)
    // 93 Hz 的男声配 300 Hz 左右的角色，约 20 个半音。
    expect(suggestPitchShift(300, 93)).toBe(20)
  })

  it('超出 -24 到 24 时截断', () => {
    expect(suggestPitchShift(1000, 100)).toBe(24)
    expect(suggestPitchShift(100, 1000)).toBe(-24)
  })

  it('模型或输入的中位数缺失、无效时没有建议值', () => {
    expect(suggestPitchShift(null, 100)).toBeNull()
    expect(suggestPitchShift(200, null)).toBeNull()
    expect(suggestPitchShift(null, null)).toBeNull()
    expect(suggestPitchShift(0, 100)).toBeNull()
    expect(suggestPitchShift(200, -1)).toBeNull()
    expect(suggestPitchShift(Number.NaN, 100)).toBeNull()
  })
})

describe('变调参数', () => {
  it('不传或传空表示自动', () => {
    expect(parsePitchShift(null)).toBeNull()
    expect(parsePitchShift('')).toBeNull()
  })

  it('接受 -24 到 24 的整数', () => {
    expect(parsePitchShift('0')).toBe(0)
    expect(parsePitchShift('12')).toBe(12)
    expect(parsePitchShift('-24')).toBe(-24)
    expect(parsePitchShift('24')).toBe(24)
  })

  it('非整数、非数字、超范围返回 422', () => {
    for (const value of ['1.5', 'abc', '25', '-25', '1e1', ' ']) {
      expect(() => parsePitchShift(value), value).toThrowError(
        expect.objectContaining({ status: 422, code: 'invalid_parameter' }),
      )
    }
  })
})
