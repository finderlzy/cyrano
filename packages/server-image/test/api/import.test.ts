// 导入命令对着真的 docker 命名卷跑一遍：旧 data 目录里的内容原样进到卷里，属主换成服务器容器的用户，旧目录一点没动。
// 帮手镜像用本机已有的 node:24-slim（服务器容器的基础镜像）；换成服务器容器自己的镜像，做法一样。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { importData } from '../../src/import'

const IMAGE = 'node:24-slim'
let dir: string
let volume: string

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' })
const inVolume = (script: string) => docker('run', '--rm', '-v', `${volume}:/data:ro`, IMAGE, 'sh', '-c', script).trim()

// 目录里每个文件的路径和内容摘要，用来比较旧目录有没有被动过。
function fingerprint(root: string): string[] {
  const out: string[] = []
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.push(`${path.slice(root.length)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`)
    }
  }
  walk(root)
  return out
}

beforeEach(() => {
  // 临时目录要放在计算容器也看得到的地方：Docker 守护进程不一定能挂宿主的 /tmp。
  const base = join(process.cwd(), '.test-output', 'import-api')
  mkdirSync(base, { recursive: true })
  dir = mkdtempSync(join(base, 'run-'))
  volume = `cyrano-test-import-${process.pid}-${Date.now()}`
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  try {
    docker('volume', 'rm', '-f', volume)
  } catch {
    // 没建出来就没有。
  }
})

// 造一份旧 data：WAL 模式的数据库（带还没合并的写入）、插件配置、素材和模型文件。
function makeOldData(): string {
  const old = join(dir, 'data')
  mkdirSync(join(old, 'datasets', '1', 'slices'), { recursive: true })
  mkdirSync(join(old, 'speakers', '1', 'models'), { recursive: true })
  writeFileSync(join(old, 'plugins.json'), '{"version":1,"plugins":{"inference":{"enabled":true}}}')
  writeFileSync(join(old, 'datasets', '1', 'slices', 'a.wav'), Buffer.from([1, 2, 3, 4]))
  writeFileSync(join(old, 'speakers', '1', 'models', 'm.pth'), Buffer.alloc(100_000, 7))
  const db = new DatabaseSync(join(old, 'cyrano.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE speakers (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)')
  for (let i = 1; i <= 50; i++) db.prepare('INSERT INTO speakers (name) VALUES (?)').run(`角色${i}`)
  db.close()
  return old
}

describe('导入旧 data 目录', () => {
  it('内容原样进到命名卷里，属主是 1000（服务器容器的 node 用户），数据库校验通过，旧目录没动', async () => {
    const old = makeOldData()
    const before = fingerprint(old)
    const result = await importData({ oldDir: old, volume, image: IMAGE })
    expect(result).toMatchObject({ volume, integrity: 'ok', tables: 2 })

    // 文件一个不少，内容一样。
    expect(inVolume('cd /data && find . -type f | sort')).toBe(
      ['./cyrano.sqlite', './datasets/1/slices/a.wav', './plugins.json', './speakers/1/models/m.pth'].join('\n'),
    )
    expect(inVolume('cat /data/plugins.json')).toBe('{"version":1,"plugins":{"inference":{"enabled":true}}}')
    expect(inVolume('sha256sum /data/speakers/1/models/m.pth | cut -d" " -f1')).toBe(createHash('sha256').update(Buffer.alloc(100_000, 7)).digest('hex'))
    // 属主换成 1000。
    expect(inVolume('stat -c %u:%g /data /data/cyrano.sqlite /data/speakers/1/models/m.pth')).toBe('1000:1000\n1000:1000\n1000:1000')
    // 旧目录一个字节都没变。
    expect(fingerprint(old)).toEqual(before)
  })

  it('卷里已经有东西就拒绝，不覆盖；force 才合并进去', async () => {
    const old = makeOldData()
    await importData({ oldDir: old, volume, image: IMAGE })
    await expect(importData({ oldDir: old, volume, image: IMAGE })).rejects.toThrow(/不是空的/)
    await expect(importData({ oldDir: old, volume, image: IMAGE, force: true })).resolves.toMatchObject({ integrity: 'ok' })
  })

  it('旧目录不是 Cyrano 的 data 目录就拒绝，也不会建出卷', async () => {
    const wrong = join(dir, 'wrong')
    mkdirSync(wrong)
    writeFileSync(join(wrong, 'something.txt'), 'x')
    await expect(importData({ oldDir: wrong, volume, image: IMAGE })).rejects.toThrow(/cyrano\.sqlite/)
    expect(docker('volume', 'ls', '-q', '--filter', `name=${volume}`).trim()).toBe('')
  })
})
