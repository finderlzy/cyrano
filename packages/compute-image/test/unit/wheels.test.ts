// 构建时的本地轮子服务：把一个目录只读地提供出来，pip 用 --find-links 指向它。
// 轮子（几个 GB）不进构建上下文，免得每层都复制一份；两份环境共用同一个目录。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pipDownloadArgs, startWheelServer, type WheelServer } from '../../src/wheels'

let dir: string
let server: WheelServer | null = null
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cyrano-wheels-'))
  writeFileSync(join(dir, 'torch-2.11.0+cu128-cp310-cp310-manylinux_2_28_x86_64.whl'), 'WHEEL')
  writeFileSync(join(dir, 'numpy-1.26.4-cp310-cp310-manylinux.whl'), 'NUMPY')
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'sub', 'secret.txt'), 'x')
})
afterEach(async () => {
  await server?.close()
  server = null
  rmSync(dir, { recursive: true, force: true })
})

describe('本地轮子服务', () => {
  it('首页列出每个文件的链接（pip 的 --find-links 认这种页面），文件名里的 + 按链接规则编码', async () => {
    server = await startWheelServer(dir)
    const page = await (await fetch(`${server.url}/`)).text()
    expect(page).toContain('href="numpy-1.26.4-cp310-cp310-manylinux.whl"')
    expect(page).toContain('href="torch-2.11.0%2Bcu128-cp310-cp310-manylinux_2_28_x86_64.whl"')
    expect(page).not.toContain('secret.txt')
  })

  it('能下载文件，内容原样；没有的文件和目录外的路径都是 404', async () => {
    server = await startWheelServer(dir)
    expect(await (await fetch(`${server.url}/numpy-1.26.4-cp310-cp310-manylinux.whl`)).text()).toBe('NUMPY')
    expect(await (await fetch(`${server.url}/torch-2.11.0%2Bcu128-cp310-cp310-manylinux_2_28_x86_64.whl`)).text()).toBe('WHEEL')
    expect((await fetch(`${server.url}/nothing.whl`)).status).toBe(404)
    expect((await fetch(`${server.url}/sub/secret.txt`)).status).toBe(404)
    expect((await fetch(`${server.url}/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404)
  })

  it('只读：不接受写入', async () => {
    server = await startWheelServer(dir)
    expect((await fetch(`${server.url}/x.whl`, { method: 'PUT', body: 'x' })).status).toBe(405)
  })
})

describe('下载轮子的 pip 命令', () => {
  it('按锁定文件当约束，不再解析依赖，要编译的包下源码包，软件源用国内镜像时由参数传进来', () => {
    const args = pipDownloadArgs({
      dir: '/w',
      constraint: '/lock.txt',
      requirements: '/tops.txt',
      noBinary: ['opencc'],
      pypi: 'https://pypi.tuna.tsinghua.edu.cn/simple',
      torchIndex: 'https://mirrors.aliyun.com/pytorch-wheels/cu128',
    })
    expect(args).toEqual(expect.arrayContaining(['download', '-d', '/w', '-c', '/lock.txt', '-r', '/tops.txt']))
    // 锁定文件已经是完整的闭包，不再解析依赖；要编译的包下源码包。
    expect(args).toContain('--no-deps')
    expect(args).toContain('--no-binary=opencc')
    expect(args).not.toContain('--only-binary=:all:')
    expect(args).toEqual(expect.arrayContaining(['--index-url', 'https://pypi.tuna.tsinghua.edu.cn/simple', '--find-links', 'https://mirrors.aliyun.com/pytorch-wheels/cu128']))
  })
})
