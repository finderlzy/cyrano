// 把旧 data 目录导入用户数据命名卷的命令：先检查旧目录和目标卷，再复制、改属主、校验数据库。
// 这里用替身代替 docker，只看它发出了哪些命令、遇到问题时怎么拒绝；真的卷见 test/api/import.test.ts。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { importData, inspectOldData, type DockerResult, type DockerRunner } from '../../src/import'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cyrano-import-unit-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function oldData(files: Record<string, string> = { 'cyrano.sqlite': 'x', 'plugins.json': '{}' }) {
  const old = join(dir, 'data')
  mkdirSync(old, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(old, name, '..'), { recursive: true })
    writeFileSync(join(old, name), content)
  }
  return old
}

// 替身 docker：记下每条命令，按顺序给出预设的结果。
function fakeDocker(results: Array<Partial<DockerResult>> = []) {
  const calls: string[][] = []
  const run: DockerRunner = async (args) => {
    calls.push(args)
    const next = results.shift() ?? {}
    return { code: 0, stdout: '', stderr: '', ...next }
  }
  return { run, calls }
}

const verifyOk = JSON.stringify({ integrity: 'ok', tables: 3 })

describe('检查旧 data 目录', () => {
  it('不存在、不是目录、没有元数据库的都拒绝，并说明原因', () => {
    expect(inspectOldData(join(dir, 'nowhere')).problems.join()).toContain('不存在')
    writeFileSync(join(dir, 'file'), 'x')
    expect(inspectOldData(join(dir, 'file')).problems.join()).toContain('不是目录')
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    expect(inspectOldData(empty).problems.join()).toContain('cyrano.sqlite')
  })

  it('有元数据库就通过；旁边有 -wal 文件时提醒先停掉旧服务', () => {
    const old = oldData()
    expect(inspectOldData(old)).toMatchObject({ problems: [], warnings: [] })
    writeFileSync(join(old, 'cyrano.sqlite-wal'), 'x')
    const found = inspectOldData(old)
    expect(found.problems).toEqual([])
    expect(found.warnings.join()).toContain('停')
  })
})

describe('导入', () => {
  it('依次：看目标卷是不是空的、复制并改属主、校验数据库；旧目录只读挂进去，目标是命名卷而不是目录', async () => {
    const old = oldData()
    const docker = fakeDocker([{}, { stdout: '0\n' }, {}, { stdout: `${verifyOk}\n` }])
    const result = await importData({ oldDir: old, docker: docker.run })

    expect(docker.calls).toHaveLength(4)
    const [create, probe, copy, verify] = docker.calls as [string[], string[], string[], string[]]
    // 先按编排文件的口径建卷（带上 compose 的标签），之后 docker compose up 不会抱怨卷不是它建的。
    expect(create.slice(0, 3)).toEqual(['volume', 'create', '--label'])
    expect(create.join(' ')).toContain('com.docker.compose.project=cyrano')
    expect(create.join(' ')).toContain('com.docker.compose.volume=cyrano-data')
    expect(create[create.length - 1]).toBe('cyrano-data')
    for (const call of [probe, copy, verify]) {
      expect(call.slice(0, 2)).toEqual(['run', '--rm'])
      // 目标是命名卷，不是宿主上的目录。
      expect(call).toContain('cyrano-data:/data')
    }
    // 旧目录只在复制那一步出现，而且是只读的。
    expect(probe.join(' ')).not.toContain(old)
    expect(copy).toContain(`${old}:/old:ro`)
    expect(verify.join(' ')).not.toContain(old)
    expect(copy.join(' ')).toContain('cp -a /old/. /data/')
    expect(copy.join(' ')).toContain('chown -R 1000:1000 /data')
    // 校验用普通用户（跟服务器容器一样的身份）跑，不用 root。
    expect(verify).toContain('node')
    expect(verify[verify.indexOf('--user') + 1]).toBe('node')
    expect(result).toMatchObject({ volume: 'cyrano-data', integrity: 'ok', tables: 3 })
  })

  it('目标卷里已经有东西就拒绝，不覆盖；加 force 才继续', async () => {
    const old = oldData()
    const refused = fakeDocker([{}, { stdout: '5\n' }])
    await expect(importData({ oldDir: old, docker: refused.run })).rejects.toThrow(/不是空的/)
    expect(refused.calls).toHaveLength(2)

    const forced = fakeDocker([{}, { stdout: '5\n' }, {}, { stdout: `${verifyOk}\n` }])
    await importData({ oldDir: old, docker: forced.run, force: true })
    expect(forced.calls).toHaveLength(4)
  })

  it('旧目录有问题时一个 docker 命令都不发', async () => {
    const docker = fakeDocker()
    await expect(importData({ oldDir: join(dir, 'nowhere'), docker: docker.run })).rejects.toThrow(/不存在/)
    expect(docker.calls).toHaveLength(0)
  })

  it('卷名和镜像可以指定', async () => {
    const docker = fakeDocker([{}, { stdout: '0\n' }, {}, { stdout: `${verifyOk}\n` }])
    await importData({ oldDir: oldData(), volume: 'other-volume', image: 'my-image:1', docker: docker.run })
    expect(docker.calls[0]!.join(' ')).toContain('com.docker.compose.volume=other-volume')
    for (const call of docker.calls.slice(1)) {
      expect(call).toContain('other-volume:/data')
      expect(call).toContain('my-image:1')
    }
  })

  it('复制失败就报错；数据库校验不通过也报错，说明卷里已经有了复制的内容', async () => {
    const old = oldData()
    const failed = fakeDocker([{}, { stdout: '0\n' }, { code: 1, stderr: 'no space left' }])
    await expect(importData({ oldDir: old, docker: failed.run })).rejects.toThrow(/复制失败.*no space left/s)

    const broken = fakeDocker([{}, { stdout: '0\n' }, {}, { stdout: JSON.stringify({ integrity: 'database disk image is malformed', tables: 0 }) }])
    await expect(importData({ oldDir: old, docker: broken.run })).rejects.toThrow(/校验没通过/)
  })
})
