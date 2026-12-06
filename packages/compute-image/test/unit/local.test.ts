// 本机材料的位置：都在主仓库根目录的 .cache/ 下，工作树里找到的也是主仓库那一份。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cacheLayout, repoRoot } from '../../src/local'

let dir: string
beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), 'cyrano-local-')))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' })

describe('仓库根目录', () => {
  it('在主仓库里和工作树里都找到主仓库', () => {
    const main = join(dir, 'main')
    mkdirSync(main)
    git(main, 'init', '-q')
    git(main, 'commit', '-q', '--allow-empty', '-m', 'x')
    git(main, 'worktree', 'add', '-q', join(dir, 'tree'))
    expect(repoRoot(main)).toBe(main)
    expect(repoRoot(join(dir, 'tree'))).toBe(main)
  })

  it('不在 git 仓库里就用给的目录', () => {
    expect(repoRoot(dir)).toBe(dir)
  })

  it('默认从本包所在的仓库找，.cache 就在它的根目录下', () => {
    expect(existsSync(join(repoRoot(), 'pnpm-workspace.yaml'))).toBe(true)
    expect(cacheLayout().root).toBe(join(repoRoot(), '.cache'))
  })
})

describe('.cache 的布局', () => {
  it('按用途分文件夹', () => {
    expect(cacheLayout('/r/.cache')).toEqual({
      root: '/r/.cache',
      gsvSource: '/r/.cache/gsv/source',
      python: '/r/.cache/gsv/python',
      rvcModels: '/r/.cache/rvc/models',
      rvcPackages: '/r/.cache/rvc/pip',
      wheels: '/r/.cache/build/wheels',
      context: '/r/.cache/build/context',
      tools: '/r/.cache/build/tools',
      stage: '/r/.cache/stage',
    })
  })
})
