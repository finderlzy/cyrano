// 语速插件登记的参数：取值范围、默认值，以及合成前把值填进合成参数。
import { describe, expect, it } from 'vitest'
import type { GsvSynthesisOptions } from '@cyrano/shared'
import { manifest } from '../../src/manifest'
import { speedParam } from '../../src/param'

describe('语速参数', () => {
  it('名字是 speed，范围与 GSV 官方界面一致，默认原速', () => {
    expect(speedParam).toMatchObject({ name: 'speed', title: '语速', min: 0.6, max: 1.65, step: 0.05, default: 1 })
    expect(speedParam.min).toBeLessThan(speedParam.default)
    expect(speedParam.max).toBeGreaterThan(speedParam.default)
  })

  it('合成前把值填进合成参数的语速', () => {
    const options: GsvSynthesisOptions = {}
    speedParam.apply({ value: 1.25, options })
    expect(options).toEqual({ speed: 1.25 })
  })

  it('是挂在推理插件扩展点上的小功能插件，没有自己的接口', () => {
    expect(manifest).toMatchObject({ name: 'speed', layer: 'small', dependencies: ['inference'], apiPrefixes: [], hasClient: true })
  })
})
