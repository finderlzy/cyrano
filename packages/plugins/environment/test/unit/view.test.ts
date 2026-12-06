import { describe, expect, it } from 'vitest'
import { availabilityText, connectionLabel, stateLabel, stepLabel } from '../../src/client/view'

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
