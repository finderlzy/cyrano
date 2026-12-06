import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Trash, place } from '../../src/files'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-files-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('place：把文件放进目标位置', () => {
  it('复制：原文件还在，目标的上级目录自动建出来', async () => {
    await writeFile(join(dir, 'a.txt'), '内容')
    await place(join(dir, 'a.txt'), join(dir, 'x', 'y', 'b.txt'), 'copy')
    expect(await readFile(join(dir, 'x', 'y', 'b.txt'), 'utf8')).toBe('内容')
    expect(existsSync(join(dir, 'a.txt'))).toBe(true)
  })

  it('移动：原文件没了', async () => {
    await writeFile(join(dir, 'a.txt'), '内容')
    await place(join(dir, 'a.txt'), join(dir, 'x', 'b.txt'), 'move')
    expect(await readFile(join(dir, 'x', 'b.txt'), 'utf8')).toBe('内容')
    expect(existsSync(join(dir, 'a.txt'))).toBe(false)
  })

  it('源文件不存在就报错，不留下空目标', async () => {
    await expect(place(join(dir, 'none'), join(dir, 'x', 'b.txt'), 'move')).rejects.toThrow()
    expect(existsSync(join(dir, 'x', 'b.txt'))).toBe(false)
  })
})

describe('Trash：先挪进回收目录，之后可以撤回或真删', () => {
  const setup = async () => {
    await mkdir(join(dir, 'data', 'sub'), { recursive: true })
    await writeFile(join(dir, 'data', 'one.txt'), '一')
    await writeFile(join(dir, 'data', 'sub', 'two.txt'), '二')
    return new Trash(join(dir, 'trash'))
  }

  it('挪走后原位置没有了；撤回后原样回来，包括被一起带走的目录', async () => {
    const trash = await setup()
    const taken = await trash.take([join(dir, 'data', 'one.txt'), join(dir, 'data', 'sub')])
    expect(existsSync(join(dir, 'data', 'one.txt'))).toBe(false)
    expect(existsSync(join(dir, 'data', 'sub'))).toBe(false)
    await taken.restore()
    expect(await readFile(join(dir, 'data', 'one.txt'), 'utf8')).toBe('一')
    expect(await readFile(join(dir, 'data', 'sub', 'two.txt'), 'utf8')).toBe('二')
  })

  it('确认后真删，回收目录里不留东西', async () => {
    const trash = await setup()
    const taken = await trash.take([join(dir, 'data', 'one.txt')])
    await taken.discard()
    expect(existsSync(join(dir, 'data', 'one.txt'))).toBe(false)
    expect(existsSync(join(dir, 'trash'))).toBe(true)
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(dir, 'trash'))).toEqual([])
  })

  it('不存在的路径直接跳过，其余照常', async () => {
    const trash = await setup()
    const taken = await trash.take([join(dir, 'data', 'missing.txt'), join(dir, 'data', 'one.txt')])
    expect(existsSync(join(dir, 'data', 'one.txt'))).toBe(false)
    await taken.restore()
    expect(existsSync(join(dir, 'data', 'one.txt'))).toBe(true)
  })

  it('撤回时原来的上级目录已经没了也能回来', async () => {
    const trash = await setup()
    const taken = await trash.take([join(dir, 'data', 'sub', 'two.txt')])
    await rm(join(dir, 'data', 'sub'), { recursive: true })
    await taken.restore()
    expect(await readFile(join(dir, 'data', 'sub', 'two.txt'), 'utf8')).toBe('二')
  })
})
