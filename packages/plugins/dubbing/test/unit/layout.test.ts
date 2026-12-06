// 文稿工程的排时间：每句按合成出来的长短依次往后排，句间留 0.3 秒；还没生成的按文字长短估。
import { describe, expect, it } from 'vitest'
import { estimateDuration, layoutSequential } from '../../src/layout'

describe('估一句要念多久', () => {
  it('中日文按字数估，字多就长；至少 0.8 秒', () => {
    expect(estimateDuration('好')).toBe(0.8)
    expect(estimateDuration('清晨的雨还没有停，街上几乎没有人。')).toBeGreaterThan(estimateDuration('清晨的雨还没有停。'))
    expect(estimateDuration('清晨的雨还没有停。')).toBeCloseTo(2, 2)
  })

  it('标点和空白不算字；英文按字母估，比中文快', () => {
    expect(estimateDuration('，。！？  ')).toBe(0.8)
    expect(estimateDuration('Hello world, this is a test.')).toBeLessThan(estimateDuration('这是一个很长的中文句子啊。'))
  })
})

describe('依次往后排', () => {
  it('第一句从 0 开始，后一句接在前一句结束的 0.3 秒之后', () => {
    const result = layoutSequential([
      { id: 1, audioDuration: 2, text: '甲' },
      { id: 2, audioDuration: 1.5, text: '乙' },
      { id: 3, audioDuration: 0.5, text: '丙' },
    ])
    expect(result).toEqual([
      { id: 1, start: 0, end: 2, estimated: false },
      { id: 2, start: 2.3, end: 3.8, estimated: false },
      { id: 3, start: 4.1, end: 4.6, estimated: false },
    ])
  })

  it('还没生成的句子按文字估时长，并标出是估的；改了前面某句的长度，后面都跟着挪', () => {
    const before = layoutSequential([
      { id: 1, audioDuration: 2, text: '甲' },
      { id: 2, audioDuration: null, text: '清晨的雨还没有停。' },
      { id: 3, audioDuration: null, text: '好' },
    ])
    expect(before[1]).toMatchObject({ start: 2.3, end: 4.3, estimated: true })
    expect(before[2]).toMatchObject({ start: 4.6, end: 5.4, estimated: true })

    const after = layoutSequential([
      { id: 1, audioDuration: 3, text: '甲' },
      { id: 2, audioDuration: null, text: '清晨的雨还没有停。' },
      { id: 3, audioDuration: null, text: '好' },
    ])
    expect(after[1]!.start).toBeCloseTo(3.3, 3)
    expect(after[2]!.start).toBeCloseTo(5.6, 3)
  })

  it('静音的句子也占一段估出来的位置，不用它已有的音频长度', () => {
    const result = layoutSequential([
      { id: 1, audioDuration: 5, text: '好', silent: true },
      { id: 2, audioDuration: 1, text: '乙' },
    ])
    expect(result[0]).toEqual({ id: 1, start: 0, end: 0.8, estimated: true })
    expect(result[1]!.start).toBeCloseTo(1.1, 3)
  })

  it('时间保留三位小数；没有句子返回空', () => {
    const result = layoutSequential([
      { id: 1, audioDuration: 1.23456, text: '甲' },
      { id: 2, audioDuration: 1, text: '乙' },
    ])
    expect(result[0]!.end).toBe(1.235)
    expect(result[1]!.start).toBe(1.535)
    expect(layoutSequential([])).toEqual([])
  })
})
