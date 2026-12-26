// 总进度和剩余时间的估算：只看当前这一步这次开跑后的进度；后面的步骤按权重推，不平均摊；估不准不给。
import { describe, expect, it } from 'vitest'
import { overallProgress, ProgressTrack, stepFraction, type WeightedStep } from '../../src/estimate'

const S = 1000

/** 从 start 起，每秒报一次进度，按 perSecond 匀速涨，报到第 seconds 秒。 */
function steady(start: number, from: number, perSecond: number, seconds: number): ProgressTrack {
  const track = new ProgressTrack()
  for (let second = 1; second <= seconds; second += 1) track.record(from + perSecond * second, start + second * S)
  return track
}

describe('剩余时间：当前这一步', () => {
  it('匀速时上下限都是按速度推出来的那个数', () => {
    // 每秒 1%，从第 1 秒报到第 50 秒（50%），还剩 50 秒。
    const track = steady(0, 0, 0.01, 50)
    expect(track.estimate(50 * S, 1, [])).toEqual({ low: 50, high: 50 })
  })

  it('开跑不到 20 秒、或进度涨不到 2% 都不给', () => {
    expect(steady(0, 0, 0.01, 10).estimate(10 * S, 1, [])).toBeNull()
    expect(steady(0, 0, 0.0003, 60).estimate(60 * S, 1, [])).toBeNull()
    expect(new ProgressTrack().estimate(60 * S, 1, [])).toBeNull()
  })

  it('续上的进度不算这次做的：从 90% 续起，50 秒涨了 5%，还剩 50 秒而不是几秒', () => {
    const track = new ProgressTrack()
    track.record(0.9, 1 * S)
    for (let second = 2; second <= 50; second += 1) track.record(0.9 + 0.001 * (second - 1), second * S)
    // 50 秒涨了约 4.9%：剩下约 5.1% 也要 50 来秒。按“已用时间 ÷ 总进度”会算成 5 秒左右。
    const result = track.estimate(50 * S, 1, [])!
    expect(result.low).toBeGreaterThanOrEqual(45)
    expect(result.high).toBeLessThanOrEqual(60)
  })

  it('最近 3 分钟停住不动：不给', () => {
    const track = steady(0, 0, 0.002, 100)
    // 之后 200 秒没有新进度。
    expect(track.estimate(300 * S, 1, [])).toBeNull()
  })

  it('前快后慢、上下限差三倍以上：不给', () => {
    const track = new ProgressTrack()
    // 前 60 秒冲到 60%，之后 3 分钟只涨 3%。
    for (let second = 1; second <= 60; second += 1) track.record(0.01 * second, second * S)
    for (let second = 61; second <= 240; second += 1) track.record(0.6 + (0.03 * (second - 60)) / 180, second * S)
    expect(track.estimate(240 * S, 1, [])).toBeNull()
  })

  it('近来比平均慢一些：下限按平均、上限按近来，给一个范围', () => {
    const track = new ProgressTrack()
    // 前 200 秒每秒 0.2%，后 200 秒每秒 0.1%（近 3 分钟都在慢的那段）。
    for (let second = 1; second <= 200; second += 1) track.record(0.002 * second, second * S)
    for (let second = 201; second <= 400; second += 1) track.record(0.4 + 0.001 * (second - 200), second * S)
    const result = track.estimate(400 * S, 1, [])!
    // 进度 0.6，剩 0.4。从第一次报进度起平均约 0.0015/秒 → 约 267 秒；近来 0.001/秒 → 400 秒。
    expect(result).toEqual({ low: 267, high: 400 })
  })
})

describe('剩余时间：后面还有步骤', () => {
  it('按权重往后推，不按步数平均摊：剩余随后面步骤的权重变，后面太重估不准就不给', () => {
    // 当前步匀速，整步约 100 秒，这一步还剩 50 秒。
    const track = steady(0, 0, 0.01, 50)
    // 后面一步权重 0.2：约 20 秒，下限乘 0.5、上限乘 2。
    expect(track.estimate(50 * S, 1, [0.2])).toEqual({ low: 60, high: 90 })
    // 后面一步权重 0.5：约 50 秒。
    expect(track.estimate(50 * S, 1, [0.5])).toEqual({ low: 75, high: 150 })
    // 后面一步权重 10（约 1000 秒）：放宽后上下限差三倍以上，不给，不会摊成“还剩一步，再加 100 秒”。
    expect(track.estimate(50 * S, 1, [10])).toBeNull()
  })

  it('后面的步骤都写了 0（几秒就完）：不往后加', () => {
    const track = steady(0, 0, 0.01, 50)
    expect(track.estimate(50 * S, 1, [0, 0])).toEqual({ low: 50, high: 50 })
  })

  it('后面有一步没写权重：不给', () => {
    const track = steady(0, 0, 0.01, 50)
    expect(track.estimate(50 * S, 1, [1, null])).toBeNull()
  })

  it('当前步没写权重或权重为 0，而后面还有要时间的步骤：没法换算，不给', () => {
    const track = steady(0, 0, 0.01, 50)
    expect(track.estimate(50 * S, null, [1])).toBeNull()
    expect(track.estimate(50 * S, 0, [1])).toBeNull()
  })
})

describe('总进度', () => {
  const step = (status: WeightedStep['status'], progress: number | null, weight: number | null): WeightedStep => ({
    status,
    progress,
    completed: null,
    total: null,
    weight,
  })

  it('按权重算：做完一个权重 0 的登记步骤几乎不涨，做完权重 9 的训练涨到九成', () => {
    expect(overallProgress([step('done', 1, 0), step('running', 0, 9), step('pending', null, 1)], false)).toBe(0)
    expect(overallProgress([step('done', 1, 0), step('done', 1, 9), step('running', 0, 1)], false)).toBeCloseTo(0.9)
    expect(overallProgress([step('done', 1, 1), step('running', 0.5, 1)], false)).toBeCloseTo(0.75)
  })

  it('没写权重按 1；权重全为 0 时各步一样重；成功为 1', () => {
    expect(overallProgress([step('done', 1, null), step('running', 0.5, null)], false)).toBeCloseTo(0.75)
    expect(overallProgress([step('done', 1, 0), step('pending', null, 0)], false)).toBeCloseTo(0.5)
    expect(overallProgress([step('pending', null, 1)], true)).toBe(1)
  })

  it('只报条数的步骤用条数', () => {
    expect(stepFraction({ progress: null, completed: 3, total: 4 })).toBe(0.75)
    expect(stepFraction({ progress: null, completed: null, total: null })).toBeNull()
    expect(overallProgress([{ status: 'running', progress: null, completed: 1, total: 4, weight: 1 }], false)).toBe(0.25)
  })
})
