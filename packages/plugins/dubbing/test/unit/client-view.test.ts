import { describe, expect, it } from 'vitest'
import { barStyle, clockTime, draggedStart, sizeLabel } from '../../src/client/view'

describe('时间轴的位置', () => {
  it('按视频时长换成百分比，超出的部分夹住', () => {
    expect(barStyle({ start: 5, end: 10 }, 20)).toEqual({ left: '25%', width: '25%' })
    const clamped = barStyle({ start: 19, end: 30 }, 20)
    expect(clamped.left).toBe('95%')
    expect(Number.parseFloat(clamped.width)).toBeLessThanOrEqual(5)
  })

  it('时长不合法时仍然画一整条，不除零', () => {
    expect(barStyle({ start: 1, end: 2 }, 0)).toEqual({ left: '0%', width: '100%' })
  })

  it('拖动按像素换成秒，不拖到负数', () => {
    expect(draggedStart(10, 100, 500, 60)).toBe(22)
    expect(draggedStart(1, -100, 500, 60)).toBe(0)
    expect(draggedStart(10, 10, 0, 60)).toBe(10)
  })

  it('时间和大小的写法', () => {
    expect(clockTime(62.5)).toBe('1:02.5')
    expect(sizeLabel(512)).toBe('512 B')
    expect(sizeLabel(2048)).toBe('2.0 KB')
  })
})
