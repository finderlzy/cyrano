import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildChildEnv, runManaged, spawnManaged } from '@cyrano/server-util/process'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-process-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    // 僵尸进程也算已经退出。
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z'
  } catch {
    return false
  }
}

async function until(predicate: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

async function readPid(file: string): Promise<number> {
  let pid = 0
  await until(async () => {
    try {
      pid = Number((await readFile(file, 'utf8')).trim())
      return pid > 0
    } catch {
      return false
    }
  })
  return pid
}

describe('子进程环境', () => {
  it('去掉用户级的 Python 路径与 conda 设置，PATH 只留环境和系统目录', () => {
    const env = buildChildEnv(
      {
        PATH: '/home/u/miniconda3/bin:/usr/bin',
        PYTHONPATH: '/home/u/lib',
        PYTHONUSERBASE: '/home/u/.local',
        CONDA_PREFIX: '/home/u/miniconda3',
        HOME: '/home/u',
      },
      '/srv/env/bin',
    )
    expect(env.PYTHONPATH).toBeUndefined()
    expect(env.PYTHONUSERBASE).toBeUndefined()
    expect(env.CONDA_PREFIX).toBeUndefined()
    expect(env.PYTHONNOUSERSITE).toBe('1')
    expect(env.PATH?.split(':')[0]).toBe('/srv/env/bin')
    expect(env.PATH).not.toContain('miniconda3')
    expect(env.HOME).toBe('/home/u')
  })
})

describe('运行并等待结束', () => {
  it('返回退出码和输出', async () => {
    const result = await runManaged('/bin/sh', ['-c', 'echo out; echo err >&2; exit 0'], { env: {} })
    expect(result).toMatchObject({ code: 0 })
    expect(result.stdout.trim()).toBe('out')
    expect(result.stderr.trim()).toBe('err')
  })

  it('非零退出抛错并带上退出码，允许失败时原样返回', async () => {
    await expect(runManaged('/bin/sh', ['-c', 'exit 3'], { env: {} })).rejects.toMatchObject({
      code: 'command_failed',
      details: { exitCode: 3 },
    })
    const result = await runManaged('/bin/sh', ['-c', 'exit 3'], { env: {}, allowFailure: true })
    expect(result.code).toBe(3)
  })

  it('命令不存在时报 command_failed', async () => {
    await expect(runManaged('/definitely/not/here', [], { env: {} })).rejects.toMatchObject({
      code: 'command_failed',
    })
  })

  it('中止时整组结束并抛出 cancelled', async () => {
    const pidFile = join(dir, 'pid')
    const controller = new AbortController()
    const running = runManaged('/bin/sh', ['-c', `sleep 30 & echo $! > ${pidFile}; wait`], {
      env: {},
      signal: controller.signal,
      graceMs: 200,
    })
    const grandchild = await readPid(pidFile)
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'cancelled' })
    await until(() => !alive(grandchild))
  })

  it('命令正常结束后，它留在后台的子进程也被清掉', async () => {
    const pidFile = join(dir, 'pid')
    await runManaged('/bin/sh', ['-c', `sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}`], { env: {} })
    const grandchild = await readPid(pidFile)
    await until(() => !alive(grandchild))
  })

  it('子进程的标准输入是空的，不会等着读宿主的输入', async () => {
    const result = await runManaged('/bin/sh', ['-c', 'cat; echo done'], { env: {} })
    expect(result.stdout.trim()).toBe('done')
  })
})

describe('长期运行的子进程', () => {
  it('停止时先请它自己退出，它能收尾', async () => {
    const marker = join(dir, 'marker')
    const child = spawnManaged(
      '/bin/sh',
      ['-c', `trap 'echo bye > ${marker}; exit 0' TERM; echo ready; while true; do sleep 0.05; done`],
      { env: {} },
    )
    await until(() => child.output().stdout.includes('ready'))
    const exit = await child.stop(3000)
    expect(exit.signal === null || exit.signal === 'SIGTERM').toBe(true)
    expect((await readFile(marker, 'utf8')).trim()).toBe('bye')
    expect(child.running).toBe(false)
  })

  it('不理会退出请求的进程，超时后被强制结束，连同它的子进程', async () => {
    const pidFile = join(dir, 'pid')
    const child = spawnManaged(
      '/bin/sh',
      ['-c', `trap '' TERM; sleep 30 & echo $! > ${pidFile}; while true; do sleep 0.05; done`],
      { env: {} },
    )
    const grandchild = await readPid(pidFile)
    const started = Date.now()
    await child.stop(300)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(alive(child.pid!)).toBe(false)
    await until(() => !alive(grandchild))
  })

  it('子进程自己退出时 exited 给出退出码', async () => {
    const child = spawnManaged('/bin/sh', ['-c', 'exit 7'], { env: {} })
    await expect(child.exited).resolves.toMatchObject({ code: 7 })
  })

  it('逐行回调输出', async () => {
    const lines: string[] = []
    const child = spawnManaged('/bin/sh', ['-c', 'echo a; echo b >&2'], {
      env: {},
      onLine: (line) => lines.push(line),
    })
    await child.exited
    expect(lines.sort()).toEqual(['a', 'b'])
  })

  it('宿主被强制结束时，它起的整组进程也随之结束', async () => {
    const script = join(dir, 'parent.ts')
    const pidFile = join(dir, 'pids')
    const processModule = join(repoRoot, 'packages/server-util/src/process.ts')
    await writeFile(
      script,
      `import { spawnManaged } from ${JSON.stringify(processModule)}
const child = spawnManaged('/bin/sh', ['-c', 'sleep 60 & echo "$$ $!" > ${pidFile}; wait'], { env: {} })
setInterval(() => {}, 1000)
`,
    )
    const parent = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: repoRoot,
      stdio: 'ignore',
    })
    let leader = 0
    let grandchild = 0
    await until(async () => {
      try {
        const [a, b] = (await readFile(pidFile, 'utf8')).trim().split(' ').map(Number)
        leader = a ?? 0
        grandchild = b ?? 0
        return leader > 0 && grandchild > 0
      } catch {
        return false
      }
    }, 15000)
    expect(alive(leader)).toBe(true)
    parent.kill('SIGKILL')
    await until(() => !alive(leader) && !alive(grandchild))
  }, 30000)
})
