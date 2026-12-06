// 推理参数扩展点的规则：登记与撤销、校验发起时的参数、合成前把参数交给各调参插件填进合成参数。
import { describe, expect, it } from 'vitest'
import type { InferenceParamProvider } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { ParamRegistry } from '../../src/params'

const speed: InferenceParamProvider = {
  name: 'speed',
  title: '语速',
  description: '语速倍数',
  min: 0.6,
  max: 1.65,
  step: 0.05,
  default: 1,
  apply({ value, options }) {
    options.speed = value
  },
}

function caught(fn: () => unknown): AppError {
  try {
    fn()
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('没有抛错')
}

describe('登记与撤销', () => {
  it('登记后出现在参数列表里，带取值范围、默认值和所属插件', () => {
    const registry = new ParamRegistry()
    registry.add(speed, () => 'speed')
    expect(registry.list()).toEqual([
      {
        name: 'speed',
        title: '语速',
        description: '语速倍数',
        type: 'number',
        min: 0.6,
        max: 1.65,
        step: 0.05,
        default: 1,
        plugin: 'speed',
      },
    ])
  })

  it('撤销后从列表里消失，也不再参与合成', () => {
    const registry = new ParamRegistry()
    const revoke = registry.add(speed, () => 'speed')
    revoke()
    expect(registry.list()).toEqual([])
    expect(registry.apply({ speed: 1.2 })).toEqual({})
  })

  it('同名的参数只能登记一个', () => {
    const registry = new ParamRegistry()
    registry.add(speed, () => 'speed')
    expect(() => registry.add({ ...speed }, () => 'other')).toThrow(/speed/)
    expect(registry.list()).toHaveLength(1)
  })

  it('撤销一个过期的登记不影响后来登记的同名参数', () => {
    const registry = new ParamRegistry()
    const revoke = registry.add(speed, () => 'speed')
    revoke()
    registry.add({ ...speed, title: '新语速' }, () => 'speed')
    revoke()
    expect(registry.list().map((param) => param.title)).toEqual(['新语速'])
  })
})

describe('校验发起时的参数', () => {
  const registry = new ParamRegistry()
  registry.add(speed, () => 'speed')

  it('没传或传空对象都可以', () => {
    expect(registry.validate(undefined)).toEqual({})
    expect(registry.validate(null)).toEqual({})
    expect(registry.validate({})).toEqual({})
  })

  it('范围内的值原样保留，含两端', () => {
    expect(registry.validate({ speed: 1.2 })).toEqual({ speed: 1.2 })
    expect(registry.validate({ speed: 0.6 })).toEqual({ speed: 0.6 })
    expect(registry.validate({ speed: 1.65 })).toEqual({ speed: 1.65 })
  })

  it('不是对象：400', () => {
    for (const value of [[], 'speed', 1]) {
      const error = caught(() => registry.validate(value))
      expect(error.status).toBe(400)
    }
  })

  it('未知参数：422 unknown_parameter，details 里列出未知的和可用的', () => {
    const error = caught(() => registry.validate({ speed: 1, pitch: 2 }))
    expect(error.status).toBe(422)
    expect(error.code).toBe('unknown_parameter')
    expect(error.details).toMatchObject({ unknown: ['pitch'], available: ['speed'] })
  })

  it('值不是数：400；超出范围：422 invalid_parameter', () => {
    expect(caught(() => registry.validate({ speed: 'fast' })).status).toBe(400)
    expect(caught(() => registry.validate({ speed: null })).status).toBe(400)
    const error = caught(() => registry.validate({ speed: 3 }))
    expect(error.status).toBe(422)
    expect(error.code).toBe('invalid_parameter')
    expect(error.details).toMatchObject({ name: 'speed', value: 3, min: 0.6, max: 1.65 })
  })

  it('参数所属插件关了（登记已撤销）就算未知参数', () => {
    const local = new ParamRegistry()
    local.add(speed, () => 'speed')()
    expect(caught(() => local.validate({ speed: 1.2 })).code).toBe('unknown_parameter')
  })
})

describe('合成前填进合成参数', () => {
  it('传了的用传的值，没传的用默认值', () => {
    const registry = new ParamRegistry()
    registry.add(speed, () => 'speed')
    expect(registry.apply({ speed: 1.3 })).toEqual({ speed: 1.3 })
    expect(registry.apply({})).toEqual({ speed: 1 })
  })

  it('记录里有、但所属插件已经关了的参数被忽略，由 GSV 取默认值', () => {
    const registry = new ParamRegistry()
    expect(registry.apply({ speed: 1.3 })).toEqual({})
  })

  it('按登记先后依次交给每个调参插件，后面的能看到前面填的', () => {
    const registry = new ParamRegistry()
    registry.add(speed, () => 'speed')
    const seen: unknown[] = []
    registry.add(
      {
        ...speed,
        name: 'double',
        default: 2,
        apply({ value, options }) {
          seen.push({ ...options })
          options.speed = (options.speed ?? 1) * value
        },
      },
      () => 'double',
    )
    expect(registry.apply({ speed: 1.2 })).toEqual({ speed: 2.4 })
    expect(seen).toEqual([{ speed: 1.2 }])
  })
})
