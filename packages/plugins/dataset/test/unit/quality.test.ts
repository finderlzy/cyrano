// 质检：不只看时长，还看文本和音量。
import { describe, expect, it } from 'vitest'
import { sliceHints, speechChars } from '../../src/quality'
import { readWavStats } from '../../src/wav'
import { makeFloatWav, makeTone } from '../../src/testing'

const ok = { duration: 5, text: 'きょうはいいてんきですね、さんぽにいきましょう', peak: 0.5, rms: 0.2, clipped: 0 }

describe('质检提示', () => {
  it('正常的切片没有提示', () => {
    expect(sliceHints(ok)).toEqual([])
  })

  it('时长：过短、过长', () => {
    expect(sliceHints({ ...ok, duration: 1.5, text: 'はい' })).toContain('too_short')
    expect(sliceHints({ ...ok, duration: 13, text: 'あ'.repeat(60) })).toContain('too_long')
  })

  it('文本为空：全是空白也算', () => {
    expect(sliceHints({ ...ok, text: '   ' })).toEqual(['text_empty'])
  })

  it('文本长度和时长对不上：字太少或太多，多半是识别错了', () => {
    expect(sliceHints({ ...ok, duration: 8, text: 'あ。' })).toContain('speech_rate')
    expect(sliceHints({ ...ok, duration: 2, text: '一'.repeat(40) })).toContain('speech_rate')
    expect(sliceHints({ ...ok, duration: 4, text: '今天天气很好，我们去散步吧。' })).toEqual([])
  })

  it('标点和空白不算字', () => {
    expect(speechChars('你好，世界！ hello...')).toBe(9)
  })

  it('音量：太小、爆音', () => {
    expect(sliceHints({ ...ok, peak: 0.02, rms: 0.004 })).toContain('too_quiet')
    expect(sliceHints({ ...ok, clipped: 500 })).toContain('clipping')
  })

  it('读不出音量时不给音量方面的提示', () => {
    expect(sliceHints({ ...ok, peak: null, rms: null, clipped: null })).toEqual([])
  })
})

describe('WAV 的时长和音量', () => {
  it('16 位整数：峰值、均方根、时长', () => {
    const stats = readWavStats(makeTone({ seconds: 2, amplitude: 0.5 }))!
    expect(stats.duration).toBeCloseTo(2, 3)
    expect(stats.peak).toBeCloseTo(0.5, 2)
    expect(stats.rms).toBeCloseTo(0.5 / Math.SQRT2, 2)
    expect(stats.clipped).toBe(0)
  })

  it('削顶的波形算爆音，没削顶的不算', () => {
    expect(readWavStats(makeTone({ seconds: 1, amplitude: 3 }))!.clipped).toBeGreaterThan(100)
    expect(readWavStats(makeTone({ seconds: 1, amplitude: 0.99 }))!.clipped).toBe(0)
  })

  it('32 位浮点也认', () => {
    const stats = readWavStats(makeFloatWav(1, 0.25))!
    expect(stats.duration).toBeCloseTo(1, 3)
    expect(stats.peak).toBeCloseTo(0.25, 2)
  })

  it('不是 WAV 返回 null', () => {
    expect(readWavStats(Buffer.from('not a wav file at all'))).toBeNull()
  })
})
