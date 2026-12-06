// 宿主作为独立进程退出时的任务：正常退出和被强杀，重启后都是“排队的接着排、运行中的记为中断”，且不留进程。
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installFakeGsv, processesUnder, startFakeCompute, waitNoProcessesUnder, type FakeCompute } from '@cyrano/plugin-gsv/testing'
import type { Task } from '@cyrano/shared'

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
const hostScript = fileURLToPath(new URL('./host-process.ts', import.meta.url))

let root: string
let child: ChildProcess | null = null
let url = ''
let compute: FakeCompute

// 计算容器在测试进程里，宿主是单独的进程：宿主没了，计算容器里没人要的任务一秒后清掉。
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-task-process-'))
  installFakeGsv(root)
  compute = await startFakeCompute(root, { workspaceTtlMs: 1000 })
})
afterEach(async () => {
  child?.kill('SIGKILL')
  child = null
  await compute.close()
  await waitNoProcessesUnder(root).catch(() => undefined)
  await rm(root, { recursive: true, force: true })
})

async function launch(): Promise<void> {
  child = spawn(process.execPath, ['--import', 'tsx', hostScript, root, compute.url], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  url = await new Promise<string>((resolve, reject) => {
    let output = ''
    child!.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      const match = /READY (\S+)/.exec(output)
      if (match) resolve(match[1]!)
    })
    child!.once('exit', (code) => reject(new Error(`宿主进程提前退出：${code}`)))
  })
}

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return response.json()
}

async function waitTask(id: number, check: (task: Task) => boolean): Promise<Task> {
  const deadline = Date.now() + 10000
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)) as Task
    if (check(task)) return task
    if (Date.now() > deadline) throw new Error(`任务 ${id} 没有到达期望的状态：${JSON.stringify(task)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const steps = (seconds: number) => [
  { id: 'a', name: '第一步', seconds: 0.1 },
  { id: 'b', name: '第二步', seconds },
]

describe.each(['SIGKILL', 'SIGTERM'] as const)('宿主进程收到 %s', (signal) => {
  it('不留进程；重启后运行中的记为中断，排队中的接着跑', async () => {
    await launch()
    const running = (await call('POST', '/api/task-probe/tasks', { steps: steps(60) })) as Task
    const queued = (await call('POST', '/api/task-probe/tasks', { steps: steps(0.1) })) as Task
    await waitTask(running.id, (task) => task.steps[1]?.status === 'running')
    expect(processesUnder(root).some((item) => item.cmdline.includes('probe_step.py'))).toBe(true)

    const exited = new Promise((resolve) => child!.once('exit', resolve))
    child!.kill(signal)
    await exited
    await waitNoProcessesUnder(root)

    await launch()
    expect(await call('GET', `/api/tasks/${running.id}`)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
      steps: [{ status: 'done' }, { status: 'failed' }],
    })
    await waitTask(queued.id, (task) => task.status === 'succeeded')
    child!.kill('SIGTERM')
  }, 40000)
})
