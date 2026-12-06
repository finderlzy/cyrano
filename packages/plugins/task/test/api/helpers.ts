// 任务接口测试的公共部分：起宿主（环境就绪、GSV 是替身、装上探针插件）、发请求、等状态。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { createNotReadyCheck, createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv,
  startFakeCompute, waitNoProcessesUnder } from '@cyrano/plugin-gsv/testing'
import type { Task } from '@cyrano/shared'
import { createTaskProbe, type ProbeState, type ProbeStep } from '../../src/testing'

export interface Reply {
  status: number
  body: any
}

export interface Harness {
  root: string
  host: Host
  probe: ProbeState
  request(path: string, init?: RequestInit): Promise<Reply>
  send(method: string, path: string, body?: unknown): Promise<Reply>
  /** 经探针插件发起一个任务。 */
  enqueue(steps: ProbeStep[], extra?: Record<string, unknown>): Promise<Task>
  task(id: number): Promise<Task>
  /** 等任务满足条件，超时抛错。 */
  waitTask(id: number, check: (task: Task) => boolean, ms?: number): Promise<Task>
  /** 关掉宿主再在同一个运行目录上起一个新的，模拟正常重启。 */
  /** beforeBoot 在旧宿主关掉之后、新宿主起来之前运行，用来改数据库这类事。 */
  restart(beforeBoot?: () => void): Promise<void>
  close(): Promise<void>
}

export interface HarnessOptions {
  environmentNotReady?: boolean
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'cyrano-task-api-'))
  installFakeGsv(root)
  const compute = await startFakeCompute(root)
  const check = options.environmentNotReady ? createNotReadyCheck() : createReadyCheck()
  let probe = createTaskProbe()
  const boot = () => {
    probe = createTaskProbe()
    return createHost({
      rootDir: root,
      dataDir: join(root, 'data'),
      port: 0,
      webDist: null,
      quiet: true,
      definitions: [...createBuiltinPlugins({ environmentCheck: check, ...compute.builtins }), probe],
    })
  }
  let host = await boot()

  const request = async (path: string, init: RequestInit = {}): Promise<Reply> => {
    const response = await fetch(`${host.url}${path}`, init)
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  const send = (method: string, path: string, body?: unknown) =>
    request(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const task = async (id: number) => (await request(`/api/tasks/${id}`)).body as Task

  const harness: Harness = {
    root,
    host,
    get probe() {
      return probe.state
    },
    request,
    send,
    async enqueue(steps, extra = {}) {
      const reply = await send('POST', '/api/task-probe/tasks', { steps, ...extra })
      if (reply.status !== 202) throw new Error(`发起探针任务失败：${JSON.stringify(reply.body)}`)
      return reply.body as Task
    },
    task,
    async waitTask(id, check, ms = 8000) {
      const deadline = Date.now() + ms
      for (;;) {
        const current = await task(id)
        if (check(current)) return current
        if (Date.now() > deadline) throw new Error(`任务 ${id} 没有到达期望的状态：${JSON.stringify(current)}`)
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    },
    async restart(beforeBoot) {
      await host.close()
      await waitNoProcessesUnder(root)
      beforeBoot?.()
      host = await boot()
      harness.host = host
    },
    async close() {
      await host.close()
      await compute.close()
      try {
        await waitNoProcessesUnder(root)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  } as Harness
  return harness
}

/** 一个探针步骤。 */
export const step = (id: string, seconds: number, extra: Partial<ProbeStep> = {}): ProbeStep => ({
  id,
  name: `步骤 ${id}`,
  seconds,
  ...extra,
})
