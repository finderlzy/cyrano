import { describe, expect, it } from 'vitest'
import { clockTime, srtTime, toSrt } from '../../src/format'

describe('字幕文件', () => {
  it('时间写法带三位毫秒', () => {
    expect(srtTime(0)).toBe('00:00:00,000')
    expect(srtTime(62.3456)).toBe('00:01:02,346')
    expect(srtTime(3661.5)).toBe('01:01:01,500')
  })

  it('按开始时间排，文字里的换行并成一行', () => {
    const text = toSrt([
      { start: 3, end: 4, text: '第二句' },
      { start: 0, end: 1.5, text: '第一句\n上半句' },
    ])
    expect(text).toBe('1\n00:00:00,000 --> 00:00:01,500\n第一句 上半句\n\n2\n00:00:03,000 --> 00:00:04,000\n第二句\n')
  })

  it('界面上的短时间', () => {
    expect(clockTime(1.25)).toBe('0:01.3')
    expect(clockTime(62.5)).toBe('1:02.5')
    expect(clockTime(3661)).toBe('1:01:01.0')
  })
})
