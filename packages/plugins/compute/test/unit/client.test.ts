// 计算端的客户端：对着真的计算容器程序（同进程里起的）测，环境里的 python 换成转交给 node 的外壳。
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAgent, type Agent } from '@cyrano/compute-agent'
import { runInTask, type TaskScope } from '@cyrano/server-util'
import { ComputeClient } from '../../src/client'

let root: string
let agent: Agent
let client: ComputeClient
let requests: string[]

function env(name: string, files: Record<string, string>) {
  const dir = join(root, 'envs', name)
  mkdirSync(join(dir, 'bin'), { recursive: true })
  const python = join(dir, 'bin', 'python')
  writeFileSync(python, `#!/bin/sh\nwhile [ "\${1#-}" != "$1" ]; do shift; done\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
  chmodSync(python, 0o755)
  for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content)
  return { python, root: dir }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-compute-'))
  const tool = env('tool', {
    'serve.js': `require('node:http').createServer((req, res) => res.end('pong ' + req.url)).listen(Number(process.argv[2]), '127.0.0.1')`,
    'slow.js': `setTimeout(() => require('node:http').createServer((req, res) => res.end('late')).listen(Number(process.argv[2]), '127.0.0.1'), 600)`,
    'crash.js': `console.error('boom'); process.exit(3)`,
  })
  agent = await startAgent({
    host: '127.0.0.1',
    port: 0,
    workDir: join(root, 'agent', 'work'),
    cacheDir: join(root, 'agent', 'cache'),
    gpu: true,
    idleSweepMs: 50,
    environments: { tool, broken: { python: join(root, 'nope'), root } },
  })
  requests = []
  client = new ComputeClient({ url: agent.url, onRequest: (method, path) => requests.push(`${method} ${path}`) })
})

afterEach(async () => {
  await agent.close()
  await rm(root, { recursive: true, force: true })
})

describe('计算容器的情况', () => {
  it('连上后报告环境、显卡和能同时跑几个', async () => {
    const status = await client.refresh()
    expect(status).toMatchObject({ url: agent.url, reachable: true, gpu: true, concurrency: 1, error: null })
    expect(status.gpuStatus).toMatchObject({ state: 'ready', reason: null })
    expect(client.available('tool')).toBe(true)
    expect(client.available('broken')).toBe(false)
    expect(client.available('nope')).toBe(false)
    expect(client.concurrency()).toBe(1)
  })

  it('连不上时什么环境都不可用', async () => {
    const offline = new ComputeClient({ url: 'http://127.0.0.1:1' })
    const status = await offline.refresh()
    expect(status.reachable).toBe(false)
    expect(status.error).toBeTruthy()
    expect(offline.available('tool')).toBe(false)
  })
})

describe('等显卡检查做完', () => {
  // 假的计算端：/health 的显卡状态由测试控制。
  async function fakeAgent(state: () => string) {
    const server: Server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          version: 1,
          gpu: state() === 'ready',
          gpuStatus: { state: state(), driverDir: null, reason: null },
          concurrency: 1,
          environments: {},
          services: [],
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
  }

  it('检查中一直等到有结果，返回新状态', async () => {
    let state = 'checking'
    const { server, url } = await fakeAgent(() => state)
    try {
      const waiting = new ComputeClient({ url })
      await waiting.refresh()
      setTimeout(() => (state = 'ready'), 150)
      const status = await waiting.waitGpuChecked({ intervalMs: 20 })
      expect(status.gpuStatus?.state).toBe('ready')
      expect(status.gpu).toBe(true)
    } finally {
      server.close()
    }
  })

  it('超时后返回最近一次的状态，不抛错', async () => {
    const { server, url } = await fakeAgent(() => 'checking')
    try {
      const waiting = new ComputeClient({ url })
      await waiting.refresh()
      const started = Date.now()
      const status = await waiting.waitGpuChecked({ timeoutMs: 150, intervalMs: 20 })
      expect(status.gpuStatus?.state).toBe('checking')
      expect(Date.now() - started).toBeLessThan(1500)
    } finally {
      server.close()
    }
  })

  it('不在检查或连不上时马上返回', async () => {
    await client.refresh()
    expect((await client.waitGpuChecked()).gpuStatus?.state).toBe('ready')
    const offline = new ComputeClient({ url: 'http://127.0.0.1:1' })
    await offline.refresh()
    const started = Date.now()
    expect((await offline.waitGpuChecked()).reachable).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })
})

describe('临时工作目录', () => {
  it('传文件、跑脚本、按行拿进度和日志、取回结果，做完就删', async () => {
    await client.refresh()
    const input = join(root, 'host', 'in.txt')
    mkdirSync(join(root, 'host'), { recursive: true })
    writeFileSync(input, 'abc')
    const lines: string[] = []
    const progress: number[] = []
    const out = join(root, 'host', 'out')
    const result = await client.withWorkspace(async (ws) => {
      await ws.upload('in/a.txt', input)
      await ws.write('job.js', `
        const fs = require('node:fs'); fs.mkdirSync(process.argv[3], { recursive: true });
        fs.writeFileSync(process.argv[3] + '/b.txt', fs.readFileSync(process.argv[2], 'utf8') + '!');
        fs.mkdirSync(process.argv[3] + '/sub', { recursive: true }); fs.writeFileSync(process.argv[3] + '/sub/c.txt', 'c');
        console.log('progress 0.5'); console.log('hello'); console.log(fs.readFileSync('conf.json', 'utf8'))`)
      await ws.write('conf.json', '{"dir":"{{workspace}}"}', { template: true })
      const run = await ws.run({
        environment: 'tool',
        script: { path: 'job.js' },
        args: ['{{workspace}}/in/a.txt', '{{workspace}}/out'],
        onLine: (line) => lines.push(line),
        onProgress: (fraction) => progress.push(fraction),
      })
      expect(await ws.downloadDir('out', out)).toEqual(['b.txt', 'sub/c.txt'])
      return run
    })
    expect(result.code).toBe(0)
    expect(progress).toEqual([0.5])
    expect(lines).toContain('hello')
    expect(lines).not.toContain('progress 0.5')
    expect(lines.find((line) => line.startsWith('{"dir"'))).not.toContain('{{workspace}}')
    expect(readFileSync(join(out, 'b.txt'), 'utf8')).toBe('abc!')
    expect(readFileSync(join(out, 'sub', 'c.txt'), 'utf8')).toBe('c')
    expect(readdirSync(join(root, 'agent', 'work'))).toEqual([])
  })

  it('出错也会删掉工作目录', async () => {
    await expect(
      client.withWorkspace(async (ws) => {
        await ws.write('a.txt', 'x')
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(readdirSync(join(root, 'agent', 'work'))).toEqual([])
  })

  it('取回目录时同名同大小的文件跳过', async () => {
    const out = join(root, 'host', 'out')
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'same.txt'), 'xx')
    await client.withWorkspace(async (ws) => {
      await ws.write('out/same.txt', 'yy')
      await ws.write('out/new.txt', 'n')
      expect(await ws.downloadDir('out', out)).toEqual(['new.txt'])
    })
    expect(readFileSync(join(out, 'same.txt'), 'utf8')).toBe('xx')
  })

  it('传整个目录时可以排除一部分', async () => {
    const dir = join(root, 'host', 'code')
    mkdirSync(join(dir, 'skip'), { recursive: true })
    writeFileSync(join(dir, 'a.py'), 'a')
    writeFileSync(join(dir, 'skip', 'b.py'), 'b')
    await client.withWorkspace(async (ws) => {
      await ws.uploadDir('code', dir, { exclude: (path) => path.startsWith('skip') })
      expect(await ws.list('code')).toEqual([{ path: 'code/a.py', size: 1 }])
    })
  })

  it('非零退出不抛错，交给调用方判断', async () => {
    const result = await client.withWorkspace(async (ws) => {
      await ws.write('x.js', `console.error('bad'); process.exit(4)`)
      return ws.run({ environment: 'tool', script: { path: 'x.js' } })
    })
    expect(result.code).toBe(4)
    expect(result.stderr).toContain('bad')
  })

  it('中止时停掉计算容器里的进程并抛错', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const running = client.withWorkspace(async (ws) => {
      await ws.write('x.js', `console.log('go'); setInterval(() => {}, 1000)`)
      return ws.run({
        environment: 'tool',
        script: { path: 'x.js' },
        signal: controller.signal,
        onLine: (line) => line === 'go' && controller.abort(),
      })
    })
    await expect(running).rejects.toMatchObject({ code: 'cancelled' })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(readdirSync(join(root, 'agent', 'work'))).toEqual([])
  })

  it('环境不可用时抛 409 environment_not_ready', async () => {
    await client.refresh()
    const failed = client.withWorkspace((ws) => ws.run({ environment: 'broken', script: { builtin: 'x.py' } }))
    await expect(failed).rejects.toMatchObject({ status: 409, code: 'environment_not_ready' })
  })

  it('大文件进模型缓存，第二次不重传', async () => {
    const file = join(root, 'host', 'model.pth')
    mkdirSync(join(root, 'host'), { recursive: true })
    writeFileSync(file, Buffer.alloc(1024 * 64, 7))
    const first = await client.cache(file)
    expect(first.startsWith(join(root, 'agent', 'cache'))).toBe(true)
    expect(first.endsWith('model.pth')).toBe(true)
    const puts = () => requests.filter((line) => line.startsWith('PUT /cache')).length
    expect(puts()).toBe(1)
    expect(await client.cache(file)).toBe(first)
    await client.withWorkspace(async (ws) => {
      await ws.linkCached('m/model.pth', file)
      expect(await ws.list('m')).toEqual([{ path: 'm/model.pth', size: 1024 * 64 }])
    })
    expect(puts()).toBe(1)
  })
})

// 假的“当前任务”：记下 note 写进去的东西。
function fakeScope(signal = new AbortController().signal): TaskScope & { stored: Record<string, unknown> } {
  const stored: Record<string, unknown> = {}
  return {
    id: 7,
    signal,
    stored,
    note: (key, value) => {
      stored[key] = structuredClone(value)
    },
    notes: () => structuredClone(stored),
    log: () => undefined,
  }
}

describe('工作区的租约', () => {
  it('做事期间登记着工作区，运行编号记进租约和当前任务；做完放开，工作区删掉', async () => {
    await client.refresh()
    const scope = fakeScope()
    let during: ReturnType<typeof client.resources.list> = []
    let workspace = ''
    await runInTask(scope, () =>
      client.withWorkspace(async (ws) => {
        await ws.write('job.js', 'console.log("ok")')
        await ws.run({ environment: 'tool', script: { path: 'job.js' } })
        during = client.resources.list()
        workspace = (scope.stored.compute as { workspace: string }).workspace
      }),
    )
    expect(during).toHaveLength(1)
    expect(during[0]).toMatchObject({ resource: { kind: 'workspace', id: workspace }, gpu: null, holder: { task: 7 } })
    const run = (during[0]!.data as { run: string }).run
    expect(run).toBeTruthy()
    expect(scope.stored.compute).toEqual({ url: agent.url, workspace, run })
    expect(client.resources.list()).toEqual([])
    expect(readdirSync(join(root, 'agent', 'work'))).toEqual([])
  })

  it('不在任务里也能用：持有者不属于任何任务，也不记进任务', async () => {
    await client.refresh()
    let holder: unknown
    await client.withWorkspace(async () => {
      holder = client.resources.list()[0]?.holder
    })
    expect(holder).toMatchObject({ task: null })
  })

  it('登记前任务就取消了：刚建的工作区当场删掉，不留给计算端去清', async () => {
    await client.refresh()
    const controller = new AbortController()
    controller.abort()
    let called = false
    await expect(
      runInTask(fakeScope(controller.signal), () =>
        client.withWorkspace(async () => {
          called = true
        }),
      ),
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(called).toBe(false)
    expect(requests.filter((line) => line.startsWith('DELETE /workspaces/'))).toHaveLength(1)
    expect(readdirSync(join(root, 'agent', 'work'))).toEqual([])
    expect(client.resources.list()).toEqual([])
  })
})

describe('大文件分块上传', () => {
  const content = Buffer.from(Array.from({ length: 100 }, (_, index) => String.fromCharCode(97 + (index % 26))).join(''))
  let proxy: Server | undefined
  afterEach(async () => {
    await new Promise((done) => (proxy ? proxy.close(done) : done(undefined)))
    proxy = undefined
  })

  const hostFile = () => {
    mkdirSync(join(root, 'host'), { recursive: true })
    const file = join(root, 'host', 'big.bin')
    writeFileSync(file, content)
    return file
  }

  // 夹在客户端和计算容器之间的转发：按序号第几次带 offset 的请求出毛病。
  // drop-request：不转发，直接断开；drop-response：转发了，但把响应断掉。
  async function brokenProxy(failAt: number | 'all', mode: 'drop-request' | 'drop-response'): Promise<string> {
    let seen = 0
    proxy = createServer((req, res) => {
      const chunked = req.method === 'PUT' && (req.url ?? '').includes('offset=')
      if (chunked) seen += 1
      const broken = chunked && (failAt === 'all' || seen === failAt)
      if (broken && mode === 'drop-request') return void req.socket.destroy()
      const forward = httpRequest(`${agent.url}${req.url}`, { method: req.method, headers: req.headers }, (back) => {
        if (broken) return void req.socket.destroy()
        res.writeHead(back.statusCode ?? 502, back.headers)
        back.pipe(res)
      })
      req.pipe(forward)
    })
    await new Promise<void>((done) => proxy!.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  }

  const small = (url: string, onRequest?: (method: string, path: string) => void) =>
    new ComputeClient({ url, chunkThreshold: 50, chunkSize: 32, retryDelayMs: 10, onRequest })

  it('超过阈值按块传，每块传完报进度，内容和整体校验都对；不超过的一次传完', async () => {
    const sent: string[] = []
    const chunked = small(agent.url, (method, path) => sent.push(`${method} ${path}`))
    const file = hostFile()
    const progress: number[] = []
    await chunked.withWorkspace(async (ws) => {
      await ws.upload('in/big.bin', file, { onProgress: (fraction) => progress.push(fraction) })
      const out = join(root, 'host', 'back.bin')
      await ws.download('in/big.bin', out)
      expect(readFileSync(out)).toEqual(content)
    })
    expect(sent.filter((item) => item.startsWith('PUT'))).toHaveLength(4)
    expect(progress).toEqual([0.32, 0.64, 0.96, 1, 1])
    const tiny = join(root, 'host', 'tiny.bin')
    writeFileSync(tiny, 'abc')
    sent.length = 0
    await chunked.withWorkspace(async (ws) => ws.upload('tiny.bin', tiny))
    expect(sent.filter((item) => item.startsWith('PUT'))).toHaveLength(1)
  })

  it('中途一块没传到，从计算容器已有的大小接着传，不从头来', async () => {
    const url = await brokenProxy(2, 'drop-request')
    const sent: string[] = []
    const client2 = small(url, (method, path) => sent.push(`${method} ${path}`))
    await client2.withWorkspace(async (ws) => {
      await ws.upload('big.bin', hostFile())
      const out = join(root, 'host', 'back.bin')
      await ws.download('big.bin', out)
      expect(readFileSync(out)).toEqual(content)
    })
    // 4 块加重传的 1 块，一共 5 次传输；没有从头再来。
    expect(sent.filter((item) => item.startsWith('PUT'))).toHaveLength(5)
  })

  it('块传到了但响应丢了：不重复传，也能继续；最后一块的响应丢了也算传完', async () => {
    for (const failAt of [2, 4]) {
      const url = await brokenProxy(failAt, 'drop-response')
      const client2 = small(url)
      await client2.withWorkspace(async (ws) => {
        await ws.upload('big.bin', hostFile())
        const out = join(root, 'host', `back-${failAt}.bin`)
        await ws.download('big.bin', out)
        expect(readFileSync(out)).toEqual(content)
      })
      await new Promise((done) => proxy!.close(done))
      proxy = undefined
    }
  })

  it('一直失败时重试几次后抛错', async () => {
    const url = await brokenProxy('all', 'drop-request')
    const sent: string[] = []
    const dead = new ComputeClient({
      url,
      chunkThreshold: 50,
      chunkSize: 32,
      retryDelayMs: 1,
      uploadRetries: 2,
      onRequest: (method, path) => sent.push(`${method} ${path}`),
    })
    await expect(dead.withWorkspace(async (ws) => ws.upload('big.bin', hostFile()))).rejects.toThrow()
    expect(sent.filter((item) => item.startsWith('PUT'))).toHaveLength(3)
  })
})

describe('常驻进程', () => {
  const request = (idleMs = 60_000) => ({
    name: 'demo',
    environment: 'tool',
    script: { builtin: 'serve.js' },
    args: ['{{port}}'],
    readyPath: '/',
    idleMs,
  })

  it('拿到经计算端转发的地址', async () => {
    const handle = await client.ensureService(request())
    const response = await fetch(`${handle.url}/hello`)
    expect(await response.text()).toBe('pong /hello')
    expect((await client.refresh()).services.demo).toMatchObject({ id: handle.id, status: 'running' })
  })

  it('临时文件只传一次，返回那一侧的路径', async () => {
    const handle = await client.ensureService(request())
    const file = join(root, 'ref.wav')
    writeFileSync(file, 'RIFFxxxx')
    const path = await handle.uploadFile(file)
    expect(existsSync(path)).toBe(true)
    expect(await handle.uploadFile(file)).toBe(path)
    expect(requests.filter((line) => line.startsWith('PUT /services')).length).toBe(1)
  })

  it('空闲停下后再要，重新起一个', async () => {
    const first = await client.ensureService(request(200))
    await sleep(600)
    expect((await client.refresh()).services.demo?.status).toBe('stopped')
    const second = await client.ensureService(request(200))
    expect(second.id).not.toBe(first.id)
    expect(await (await fetch(`${second.url}/x`)).text()).toBe('pong /x')
  })

  it('停掉常驻进程', async () => {
    await client.ensureService(request())
    await client.stopService('demo')
    expect((await client.refresh()).services.demo?.status).toBe('stopped')
    await client.stopService('never-started')
  })

  it('环境不可用时抛 409 environment_not_ready', async () => {
    await expect(client.ensureService({ ...request(), environment: 'broken' })).rejects.toMatchObject({
      status: 409,
      code: 'environment_not_ready',
    })
  })

  // 起服务不在一个请求里等完：POST 立即返回，之后长轮询状态。
  it('冷启动慢时分几次长轮询，就绪后才返回', async () => {
    const polling = new ComputeClient({ url: agent.url, serviceWaitMs: 200, onRequest: (method, path) => requests.push(`${method} ${path}`) })
    const handle = await polling.ensureService({ ...request(), script: { builtin: 'slow.js' } })
    expect(await (await fetch(`${handle.url}/x`)).text()).toBe('late')
    expect(requests.filter((line) => line === 'POST /services')).toHaveLength(1)
    expect(requests.filter((line) => line === 'GET /services/demo').length).toBeGreaterThan(1)
  })

  it('起不来时抛出计算端记下的 502 和日志', async () => {
    const error = await client.ensureService({ ...request(), script: { builtin: 'crash.js' } }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ name: 'ComputeUnavailable', details: { status: 502, code: 'service_failed' } })
    expect(JSON.stringify((error as { details: { details: unknown } }).details.details)).toContain('boom')
  })

  it('一直没就绪时，总共只等 startTimeoutMs 加 10 秒', async () => {
    // 假的计算端：常驻进程永远在启动。
    const server: Server = createServer((req, res) => {
      req.resume()
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ name: 'demo', id: 'x', environment: 'tool', status: 'starting', startedAt: '', idleMs: 1 }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const stuck = new ComputeClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
      const started = Date.now()
      // startTimeoutMs 取负数，让总时长只剩 300 毫秒。
      await expect(stuck.ensureService({ ...request(), startTimeoutMs: -9_700 })).rejects.toMatchObject({
        name: 'ComputeUnavailable',
        message: expect.stringContaining('没有就绪'),
      })
      expect(Date.now() - started).toBeLessThan(3000)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('模型', () => {
  const DATA = Buffer.from('model-bytes')
  let source: Server
  let models: ComputeClient

  async function startModels(body: Buffer | null, options: { delayMs?: number; workspaceTtlMs?: number } = {}) {
    source = createServer((_req, res) => {
      const reply = () => (body ? res.writeHead(200).end(body) : res.writeHead(404).end())
      if (options.delayMs) setTimeout(reply, options.delayMs)
      else reply()
    })
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(source.address() as AddressInfo).port}`
    const tool = env('with-models', { 'noop.js': 'console.log("ran")' })
    const second = await startAgent({
      host: '127.0.0.1',
      port: 0,
      workDir: join(root, 'agent2', 'work'),
      cacheDir: join(root, 'agent2', 'cache'),
      gpu: false,
      idleSweepMs: 20,
      workspaceTtlMs: options.workspaceTtlMs,
      environments: {
        tool: {
          ...tool,
          models: {
            m: {
              title: '模型',
              path: 'models/m',
              sources: [{ site: 'modelscope', repo: 'o/r' }],
              files: [{ path: 'w.bin', size: DATA.length, sha256: createHash('sha256').update(DATA).digest('hex') }],
            },
          },
        },
      },
      models: { endpoints: { modelscope: base, hfMirror: base, huggingface: base }, retryDelayMs: 0, attempts: 1 },
    })
    models = new ComputeClient({ url: second.url })
    return second
  }

  it('跑脚本前先备好要用的模型，下载进度进这次运行的日志；之后已在，不再下载', async () => {
    const second = await startModels(DATA)
    try {
      const lines: string[] = []
      await models.withWorkspace(async (ws) => {
        const result = await ws.run({ environment: 'tool', script: { builtin: 'noop.js' }, models: ['tool/m'], onLine: (line) => lines.push(line) })
        expect(result.code).toBe(0)
      })
      expect(lines.join('\n')).toMatch(/下载完成/)
      expect(lines.at(-1)).toBe('ran')
      expect((await models.models())[0]!.files[0]!.present).toBe(true)
      const again: string[] = []
      await models.ensureModels(['tool/m'], { onLine: (line) => again.push(line) })
      expect(again).toEqual([])
    } finally {
      await second.close()
      source.close()
    }
  })

  it('下载比工作目录的存活时间还久：下载期间工作目录不被清掉，下完照常跑脚本', async () => {
    const second = await startModels(DATA, { delayMs: 600, workspaceTtlMs: 100 })
    try {
      await models.withWorkspace(async (ws) => {
        const result = await ws.run({ environment: 'tool', script: { builtin: 'noop.js' }, models: ['tool/m'] })
        expect(result.code).toBe(0)
      })
    } finally {
      await second.close()
      source.close()
    }
  })

  it('下不下来：抛 502 model_download_failed，脚本不跑', async () => {
    const second = await startModels(null)
    try {
      await expect(
        models.withWorkspace((ws) => ws.run({ environment: 'tool', script: { builtin: 'noop.js' }, models: ['tool/m'] })),
      ).rejects.toMatchObject({ status: 502, code: 'model_download_failed' })
    } finally {
      await second.close()
      source.close()
    }
  })
})
