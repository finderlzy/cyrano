import { describe, expect, it } from 'vitest'
import { availabilityText, connectionLabel, gpuNotice, stateLabel, stepLabel } from '../../src/client/view'

describe('界面文字', () => {
  it('整体状态的叫法：就绪、没就绪', () => {
    expect(stateLabel('ready')).toBe('就绪')
    expect(stateLabel('not_ready')).toBe('没就绪')
  })

  it('compute 一步的状态：已完成、失败，没检测到时是未完成', () => {
    expect(stepLabel('done')).toBe('已完成')
    expect(stepLabel('failed')).toBe('失败')
    expect(stepLabel('pending')).toBe('未完成')
    expect(stepLabel('running')).toBe('检测中')
  })

  it('计算端地址旁的连接状态：已连接、连不上，没检测到时是未检测', () => {
    expect(connectionLabel('done')).toBe('已连接')
    expect(connectionLabel('failed')).toBe('连不上')
    expect(connectionLabel('running')).toBe('检测中')
    expect(connectionLabel('pending')).toBe('未检测')
  })

  it('环境就绪情况：就绪，或未就绪加原因', () => {
    expect(availabilityText({ available: true, reason: null })).toBe('就绪')
    expect(availabilityText({ available: false, reason: '缺少 RVC 模型目录' })).toBe('未就绪：缺少 RVC 模型目录')
    expect(availabilityText({ available: false, reason: null })).toBe('未就绪')
  })
})

describe('显卡提示', () => {
  const gpu = (state: any, reason: string | null = null) => ({ state, driverDir: null, reason })

  it('能用或连不上计算端时没有提示', () => {
    expect(gpuNotice(null)).toBeNull()
    expect(gpuNotice(gpu('ready'))).toBeNull()
  })

  it('没有显卡、检查中、用不了各一句，用不了带原因', () => {
    expect(gpuNotice(gpu('none'))?.summary).toContain('没有显卡')
    expect(gpuNotice(gpu('checking'))?.summary).toContain('正在检查')
    const unusable = gpuNotice(gpu('unusable', '显卡太老'))
    expect(unusable?.summary).toContain('用 CPU 跑')
    expect(unusable?.summary).toContain('显卡太老')
    expect(unusable?.lines).toEqual([])
  })

  it('找不到驱动：说明用 CPU、怎么找目录、三种部署方式怎么填', () => {
    const notice = gpuNotice(gpu('driver_missing'))!
    expect(notice.summary).toContain('用 CPU 跑，会很慢')
    const codes = notice.lines.map((line) => line.code)
    expect(codes).toContain("find / -name 'libcuda.so.1' 2>/dev/null")
    expect(codes).toContain("ck.start_agent(driver_dir='/那个目录')")
    expect(codes).toContain('CYRANO_COMPUTE_DRIVER_DIR: /那个目录')
    expect(codes).toContain('CYRANO_COMPUTE_DRIVER_DIR=/那个目录')
    expect(notice.lines.map((line) => line.text).join('')).toContain('没有任何输出')
  })

  it('指定的目录没有驱动时把原因带上', () => {
    expect(gpuNotice(gpu('driver_missing', '指定的目录里没有驱动：/x'))?.summary).toContain('指定的目录里没有驱动')
  })
})
