// 清洗步骤扩展点的登记处：排序、撤销、编号不能重复。
import { describe, expect, it } from 'vitest'
import type { PreprocessStepProvider } from '@cyrano/shared'
import { StepRegistry } from '../../src/steps'

const step = (id: string, order: number, skippable = false): PreprocessStepProvider => ({
  id,
  title: id,
  description: '',
  order,
  skippable,
  run: async () => undefined,
})

describe('清洗步骤登记处', () => {
  it('按声明的顺序排，与登记先后无关；顺序相同按编号', () => {
    const registry = new StepRegistry()
    registry.add(step('slice', 30), () => 'slice')
    registry.add(step('separate', 10), () => 'separate')
    registry.add(step('b', 20), () => null)
    registry.add(step('a', 20), () => null)
    expect(registry.list().map((item) => item.id)).toEqual(['separate', 'a', 'b', 'slice'])
    expect(registry.list()[0]).toMatchObject({ id: 'separate', plugin: 'separate', skippable: false })
  })

  it('撤销后不再出现，也取不到', () => {
    const registry = new StepRegistry()
    const undo = registry.add(step('dereverb', 20, true), () => 'dereverb')
    expect(registry.get('dereverb')).toBeTruthy()
    undo()
    expect(registry.list()).toEqual([])
    expect(registry.get('dereverb')).toBeUndefined()
  })

  it('编号不能重复，写法要规范', () => {
    const registry = new StepRegistry()
    registry.add(step('asr', 40), () => null)
    expect(() => registry.add(step('asr', 41), () => null)).toThrow()
    expect(() => registry.add(step('Bad Id', 1), () => null)).toThrow()
  })
})
