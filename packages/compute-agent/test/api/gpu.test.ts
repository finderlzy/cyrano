import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAgent, type Agent } from '../../src/agent'
import type { HealthResponse } from '../../src/protocol'

let root: string
let agent: Agent | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cyrano-gpu-api-'))
})
afterEach(async () => {
  await agent?.close()
  agent = undefined
  rmSync(root, { recursive: true, force: true })
})

async function start(options: { gpu?: boolean; check?: () => Promise<{ ok: true }> } = {}) {
  mkdirSync(join(root, 'dev'), { recursive: true })
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'dev', 'nvidia0'), '')
  writeFileSync(join(root, 'lib', 'libcuda.so.1'), '')
  agent = await startAgent({
    host: '127.0.0.1',
    port: 0,
    workDir: join(root, 'work'),
    cacheDir: join(root, 'cache'),
    environments: { tool: { python: process.execPath, root } },
    gpu: options.gpu,
    gpuDetect: { root, driverDir: '/lib', check: options.check },
  })
  return async () => (await (await fetch(`${agent!.url}/health`)).json()) as HealthResponse
}

describe('/health 里的显卡', () => {
  it('检查没做完时 gpu 为 false、状态 checking，做完后 gpu 为 true、状态 ready 并带驱动目录', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const health = await start({ check: async () => (await gate, { ok: true }) })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(await health()).toMatchObject({ gpu: false, gpuStatus: { state: 'checking', driverDir: '/lib' } })
    release()
    await agent!.gpuSettled
    expect(await health()).toMatchObject({ gpu: true, gpuStatus: { state: 'ready', driverDir: '/lib', reason: null } })
  })

  it('torch 用不了：gpu 为 false，状态 unusable 带原因', async () => {
    const health = await start({ check: async () => ({ ok: false, reason: '显卡太老' }) as never })
    await agent!.gpuSettled
    expect(await health()).toMatchObject({ gpu: false, gpuStatus: { state: 'unusable', reason: '显卡太老' } })
  })

  it('CYRANO_COMPUTE_GPU 覆盖不做检查：true 直接 ready，false 直接 none', async () => {
    const check = async () => {
      throw new Error('不该检查')
    }
    let health = await start({ gpu: true, check })
    await agent!.gpuSettled
    expect(await health()).toMatchObject({ gpu: true, gpuStatus: { state: 'ready' } })
    await agent!.close()
    health = await start({ gpu: false, check })
    await agent!.gpuSettled
    expect(await health()).toMatchObject({ gpu: false, gpuStatus: { state: 'none' } })
  })

  it('找到的驱动目录接在环境自己的 LD_LIBRARY_PATH 后面，传给子进程', async () => {
    const python = join(root, 'python')
    writeFileSync(python, `#!/bin/sh\nwhile [ "\${1#-}" != "$1" ]; do shift; done\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
    chmodSync(python, 0o755)
    writeFileSync(join(root, 'show.js'), 'console.log("LD=" + process.env.LD_LIBRARY_PATH)')
    await start({ gpu: true })
    await agent!.close()
    agent = await startAgent({
      host: '127.0.0.1',
      port: 0,
      workDir: join(root, 'work2'),
      cacheDir: join(root, 'cache2'),
      environments: { tool: { python, root, vars: { LD_LIBRARY_PATH: '/env/lib' } } },
      gpu: true,
      gpuDetect: { root, driverDir: '/lib' },
    })
    const post = async (path: string, body?: unknown) =>
      (await (await fetch(`${agent!.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json()) as any
    const ws = await post('/workspaces')
    const run = await post(`/workspaces/${ws.id}/runs`, { environment: 'tool', script: { builtin: 'show.js' } })
    const lines: string[] = []
    let since = 0
    for (let i = 0; i < 50; i++) {
      const status = (await (await fetch(`${agent!.url}/workspaces/${ws.id}/runs/${run.id}?since=${since}&wait=500`)).json()) as any
      lines.push(...status.lines)
      since = status.next
      if (status.status === 'exited') break
    }
    expect(lines.join('\n')).toContain('LD=/env/lib:/lib')
  })
})

describe('显卡检查期间收到的任务先等', () => {
  const post = async (path: string, body?: unknown) =>
    (await (await fetch(`${agent!.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json()) as any
  const get = async (path: string) => (await (await fetch(`${agent!.url}${path}`)).json()) as any

  async function startWaiting(options: { check: () => Promise<{ ok: true }>; gpuWaitMs?: number; workspaceTtlMs?: number }) {
    const python = join(root, 'python')
    writeFileSync(python, `#!/bin/sh\nwhile [ "\${1#-}" != "$1" ]; do shift; done\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
    chmodSync(python, 0o755)
    writeFileSync(join(root, 'hello.js'), 'console.log("hello")')
    mkdirSync(join(root, 'dev'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(root, 'dev', 'nvidia0'), '')
    writeFileSync(join(root, 'lib', 'libcuda.so.1'), '')
    agent = await startAgent({
      host: '127.0.0.1',
      port: 0,
      workDir: join(root, 'work'),
      cacheDir: join(root, 'cache'),
      environments: { tool: { python, root } },
      gpuDetect: { root, driverDir: '/lib', check: options.check },
      gpuWaitMs: options.gpuWaitMs,
      workspaceTtlMs: options.workspaceTtlMs,
      idleSweepMs: 20,
    })
  }

  const readRun = async (ws: string, run: string) => {
    const lines: string[] = []
    let since = 0
    for (let i = 0; i < 50; i++) {
      const status = (await (await fetch(`${agent!.url}/workspaces/${ws}/runs/${run}?since=${since}&wait=500`)).json()) as any
      lines.push(...status.lines)
      since = status.next
      if (status.status === 'exited') break
    }
    return lines
  }

  it('检查中发起 run 会等，检查完立刻开始，日志里没有超时说明', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await startWaiting({ check: async () => (await gate, { ok: true }) })
    const ws = await post('/workspaces')
    let created = false
    const pending = post(`/workspaces/${ws.id}/runs`, { environment: 'tool', script: { builtin: 'hello.js' } }).then((run) => {
      created = true
      return run
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(created).toBe(false)
    // 别的接口不等。
    expect((await fetch(`${agent!.url}/health`)).status).toBe(200)
    release()
    const run = await pending
    const lines = await readRun(ws.id, run.id)
    expect(lines.join('\n')).toContain('hello')
    expect(lines.join('\n')).not.toContain('显卡检查等了')
  })

  it('等超时后照样开始，运行日志记一行原因', async () => {
    await startWaiting({ check: () => new Promise(() => {}), gpuWaitMs: 100 })
    const ws = await post('/workspaces')
    const run = await post(`/workspaces/${ws.id}/runs`, { environment: 'tool', script: { builtin: 'hello.js' } })
    const lines = await readRun(ws.id, run.id)
    expect(lines.join('\n')).toContain('hello')
    expect(lines.join('\n')).toContain('显卡检查等了')
  })

  it('等待期间工作目录不被当成闲置删掉', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await startWaiting({ check: async () => (await gate, { ok: true }), workspaceTtlMs: 50 })
    const ws = await post('/workspaces')
    const pending = post(`/workspaces/${ws.id}/runs`, { environment: 'tool', script: { builtin: 'hello.js' } })
    await new Promise((resolve) => setTimeout(resolve, 400))
    release()
    const run = await pending
    expect(run.id).toBeTruthy()
  })

  // 起常驻进程时的等待放在后台：POST 立即返回 starting，等完显卡才拉起进程。
  it('检查中要常驻进程，POST 不等，进程等检查做完才起', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await startWaiting({ check: async () => (await gate, { ok: true }), gpuWaitMs: 5000 })
    writeFileSync(join(root, 'serve.js'), 'require("node:http").createServer((q, r) => r.end("ok")).listen(Number(process.argv[2]), "127.0.0.1")')
    const posted = await post('/services', { name: 'svc', environment: 'tool', script: { builtin: 'serve.js' }, args: ['{{port}}'], readyPath: '/', idleMs: 60_000 })
    expect(posted.status).toBe('starting')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect((await get('/services/svc')).status).toBe('starting')
    expect((await get('/audit')).entries.filter((entry: any) => entry.kind === 'service')).toEqual([])
    release()
    expect((await get('/services/svc?wait=10000')).status).toBe('running')
  })

  it('等显卡期间被停掉就不再起进程', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await startWaiting({ check: async () => (await gate, { ok: true }), gpuWaitMs: 5000 })
    writeFileSync(join(root, 'serve.js'), 'require("node:http").createServer((q, r) => r.end("ok")).listen(Number(process.argv[2]), "127.0.0.1")')
    await post('/services', { name: 'svc', environment: 'tool', script: { builtin: 'serve.js' }, args: ['{{port}}'], readyPath: '/', idleMs: 60_000 })
    expect((await fetch(`${agent!.url}/services/svc`, { method: 'DELETE' })).status).toBe(204)
    release()
    await agent!.gpuSettled
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await get('/services/svc')).status).toBe('stopped')
    expect((await get('/audit')).entries.filter((entry: any) => entry.kind === 'service')).toEqual([])
  })
})
