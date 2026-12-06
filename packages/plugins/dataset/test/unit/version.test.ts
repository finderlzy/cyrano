import { describe, expect, it } from 'vitest'
import { INITIAL_VERSION, bumpForAdd, bumpForRemove, bumpForReplace } from '../../src/version'

describe('数据集版本号（docs/api.md 5.1）', () => {
  it('新建的数据集是 1.0.0', () => {
    expect(INITIAL_VERSION).toBe('1.0.0')
  })

  it('新增素材：第二段加 1，第三段归零', () => {
    expect(bumpForAdd('1.0.0')).toBe('1.1.0')
    expect(bumpForAdd('1.1.7')).toBe('1.2.0')
    expect(bumpForAdd('3.9.2')).toBe('3.10.0')
  })

  it('删除素材：第三段加 1', () => {
    expect(bumpForRemove('1.1.0')).toBe('1.1.1')
    expect(bumpForRemove('2.0.9')).toBe('2.0.10')
  })

  it('整体更换素材、删除数据集后的空数据集：第一段加 1，后两段归零', () => {
    expect(bumpForReplace('1.0.0')).toBe('2.0.0')
    expect(bumpForReplace('1.1.1')).toBe('2.0.0')
    expect(bumpForReplace('9.4.5')).toBe('10.0.0')
  })

  it('版本号写法不对就报错，不悄悄放过', () => {
    for (const bad of ['1.0', '1.0.0.0', 'a.b.c', '', '1.-1.0']) {
      expect(() => bumpForAdd(bad)).toThrowError(/版本号/)
    }
  })

  it('连续变化的例子：1.0.0 → 加 → 1.1.0 → 删 → 1.1.1 → 加 → 1.2.0 → 更换 → 2.0.0', () => {
    let version = INITIAL_VERSION
    version = bumpForAdd(version)
    expect(version).toBe('1.1.0')
    version = bumpForRemove(version)
    expect(version).toBe('1.1.1')
    version = bumpForAdd(version)
    expect(version).toBe('1.2.0')
    version = bumpForReplace(version)
    expect(version).toBe('2.0.0')
  })
})
