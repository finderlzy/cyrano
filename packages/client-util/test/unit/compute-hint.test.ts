// 发起任务的按钮旁边的计算端提示：状态到文案、按钮能不能点的映射。
import { describe, expect, it } from 'vitest'
import type { ComputeGpuStatus, EnvironmentStatus } from '@cyrano/shared'
import { computeHint } from '../../src/compute-hint'

function status(gpu: ComputeGpuStatus | null, overrides: Partial<EnvironmentStatus> = {}): EnvironmentStatus {
  return {
    status: 'ready',
    version: '1',
    steps: [],
    computeUrl: 'http://127.0.0.1:3300',
    environments: {
      cleaning: { available: true, reason: null },
      gsv: { available: true, reason: null },
      rvc: { available: true, reason: null },
    },
    gpu,
    gsv: { status: 'stopped', model: null },
    ...overrides,
  }
}
const gpu = (state: ComputeGpuStatus['state'], reason: string | null = null): ComputeGpuStatus => ({ state, driverDir: null, reason })

describe('computeHint：计算端状态旁边的提示', () => {
  it('还没读到状态、显卡可用：不显示，按钮照常', () => {
    expect(computeHint(null)).toBeNull()
    expect(computeHint(status(gpu('ready')))).toBeNull()
  })

  it('检查中：按钮不能点，转圈，写“正在检查计算端……”', () => {
    expect(computeHint(status(gpu('checking')))).toEqual({ blocked: true, spinning: true, text: '正在检查计算端……', settingsLink: false })
  })

  it('检查太久：按钮恢复可点，不转圈，说明会按检查结果执行', () => {
    expect(computeHint(status(gpu('checking')), true)).toEqual({
      blocked: false,
      spinning: false,
      text: '计算端还在检查，可以先发起，会按检查结果执行',
      settingsLink: false,
    })
  })

  it('没找到驱动、显卡用不了：按钮可点，一句话加设置页链接', () => {
    expect(computeHint(status(gpu('driver_missing')))).toEqual({ blocked: false, spinning: false, text: '没找到显卡驱动，会用 CPU 跑，很慢', settingsLink: true })
    expect(computeHint(status(gpu('unusable', '显卡太老')))).toMatchObject({ blocked: false, text: '显卡用不了，会用 CPU 跑，很慢', settingsLink: true })
  })

  it('没有显卡：按钮可点，说会用 CPU 跑，没有解决办法所以不带链接', () => {
    expect(computeHint(status(gpu('none')))).toEqual({ blocked: false, spinning: false, text: '计算端没有显卡，会用 CPU 跑，很慢', settingsLink: false })
  })

  it('连不上计算端：按钮不能点，附设置页链接，优先于显卡状态', () => {
    const offline = computeHint(status(null, { status: 'not_ready' }))
    expect(offline).toEqual({ blocked: true, spinning: false, text: '连不上计算端，去设置页检查地址', settingsLink: true })
    expect(computeHint(status(gpu('checking'), { status: 'not_ready' }))).toEqual(offline)
    expect(computeHint(status(null, { computeUrl: null }))).toEqual(offline)
  })
})
