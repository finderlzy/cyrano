// 计算容器的模型接口：列出状态、确保模型在（缺的从来源下载），进度经任务取；启动时在环境根目录里建链接。
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAgent, type Agent, type ModelJobStatus } from '../../src/index'

const DATA = Buffer.from('0123456789abcdef')
let dir: string
let source: Server
let agent: Agent
let hits: number
let delayMs: number

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-agent-models-'))
  hits = 0
  delayMs = 0
  source = createServer((req, res) => {
    hits++
    if (!req.url?.endsWith('/resolve/master/w.bin')) return void res.writeHead(404).end()
    setTimeout(() => res.writeHead(200, { 'content-length': DATA.length }).end(DATA), delayMs)
  })
  await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(source.address() as AddressInfo).port}`
  const root = join(dir, 'env-root')
  mkdirSync(root, { recursive: true })
  agent = await startAgent({
    host: '127.0.0.1',
    port: 0,
    workDir: join(dir, 'work'),
    cacheDir: join(dir, 'cache'),
    gpu: false,
    idleSweepMs: 20,
    workspaceTtlMs: 150,
    environments: {
      tool: {
        python: '/bin/true',
        root,
        models: {
          weights: {
            title: '权重',
            path: 'models/weights',
            sources: [{ site: 'modelscope', repo: 'o/r' }],
            files: [{ path: 'w.bin', size: DATA.length, sha256: createHash('sha256').update(DATA).digest('hex') }],
          },
        },
      },
    },
    models: { endpoints: { modelscope: base, hfMirror: base, huggingface: base }, retryDelayMs: 0 },
  })
})

afterEach(async () => {
  await agent.close()
  await new Promise((resolve) => source.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const get = async (path: string) => (await fetch(`${agent.url}${path}`)).json() as Promise<any>

async function ensure(refs: unknown, workspace?: unknown) {
  return fetch(`${agent.url}/models/ensure`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refs, workspace }) })
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const createWorkspace = async () => ((await (await fetch(`${agent.url}/workspaces`, { method: 'POST' })).json()) as { id: string }).id
const workspaceExists = async (id: string) => (await fetch(`${agent.url}/workspaces/${id}/files`)).status !== 404

async function finish(id: string): Promise<ModelJobStatus & { all: string[] }> {
  const all: string[] = []
  let since = 0
  for (;;) {
    const status = (await get(`/models/jobs/${id}?since=${since}&wait=1000`)) as ModelJobStatus
    all.push(...status.lines)
    since = status.next
    if (status.status !== 'running') return { ...status, all }
  }
}

describe('模型接口', () => {
  it('启动时在环境根目录里建好指向缓存的链接；没下之前文件不在', async () => {
    expect(lstatSync(join(dir, 'env-root', 'models', 'weights')).isSymbolicLink()).toBe(true)
    const { models } = await get('/models')
    expect(models).toMatchObject([{ ref: 'tool/weights', title: '权重', files: [{ path: 'w.bin', present: false }] }])
  })

  it('确保模型在：缺的下载，进度从任务里取；下好后脚本按环境里的相对路径就读得到', async () => {
    const response = await ensure(['tool/weights'])
    expect(response.status).toBe(201)
    const job = await finish(((await response.json()) as { id: string }).id)
    expect(job.status).toBe('done')
    expect(job.all.join('\n')).toMatch(/下载完成/)
    // 总进度按字节报，下完是满的。
    expect(job.progress).toBe(1)
    expect(readFileSync(join(dir, 'env-root', 'models', 'weights', 'w.bin'))).toEqual(DATA)
    expect((await get('/models')).models[0].files[0].present).toBe(true)

    // 已经在了：不再请求来源。
    const before = hits
    await finish(((await (await ensure(['tool/weights'])).json()) as { id: string }).id)
    expect(hits).toBe(before)
  })

  it('下不下来：任务以失败结束并给出原因；引用不对当场 400', async () => {
    const bad = await ensure(['tool/不存在'])
    expect(bad.status).toBe(400)
    expect((await ensure('不是数组')).status).toBe(400)
    expect((await get('/models/jobs/nope')).code).toBe('not_found')

    await agent.close()
    const failing = await startAgent({
      host: '127.0.0.1',
      port: 0,
      workDir: join(dir, 'work2'),
      cacheDir: join(dir, 'cache2'),
      gpu: false,
      environments: {
        tool: {
          python: '/bin/true',
          root: join(dir, 'env-root'),
          models: {
            weights: { title: '权重', path: 'models/other', sources: [{ site: 'modelscope', repo: 'o/r' }], files: [{ path: 'missing.bin', size: 3, sha256: 'x' }] },
          },
        },
      },
      models: { endpoints: { modelscope: `http://127.0.0.1:${(source.address() as AddressInfo).port}`, hfMirror: 'http://127.0.0.1:1', huggingface: 'http://127.0.0.1:1' }, retryDelayMs: 0, attempts: 1 },
    })
    agent = failing
    const started = await ensure(['tool/weights'])
    const job = await finish(((await started.json()) as { id: string }).id)
    expect(job.status).toBe('failed')
    expect(job.error).toMatch(/tool\/weights\/missing\.bin.*所有来源都失败/)
    expect(existsSync(join(dir, 'cache2', 'models', 'tool', 'weights', 'missing.bin'))).toBe(false)
  })

  describe('为工作目录下载', () => {
    it('下载期间工作目录算在用，不因超过存活时间被清；下完后照常按存活时间过期', async () => {
      delayMs = 600
      const ws = await createWorkspace()
      const job = ((await (await ensure(['tool/weights'], ws)).json()) as { id: string }).id
      await sleep(400)
      expect(await workspaceExists(ws)).toBe(true)
      expect((await finish(job)).status).toBe('done')
      expect(await workspaceExists(ws)).toBe(true)
      await sleep(600)
      expect(await workspaceExists(ws)).toBe(false)
    })

    it('下载失败也把占用放回去，之后照常过期', async () => {
      delayMs = 300
      rmSync(join(dir, 'cache'), { recursive: true, force: true })
      const ws = await createWorkspace()
      // 来源只回错的内容，校验不过，下载失败。
      source.removeAllListeners('request')
      source.on('request', (_req, res) => void setTimeout(() => res.writeHead(200).end('bad'), delayMs))
      const job = ((await (await ensure(['tool/weights'], ws)).json()) as { id: string }).id
      await sleep(250)
      expect(await workspaceExists(ws)).toBe(true)
      expect((await finish(job)).status).toBe('failed')
      await sleep(600)
      expect(await workspaceExists(ws)).toBe(false)
    })

    it('工作目录不存在按 404 报；不带 workspace 的下载不拦任何工作目录过期', async () => {
      expect((await ensure(['tool/weights'], 'nope')).status).toBe(404)
      expect((await ensure(['tool/weights'], 5)).status).toBe(400)
      delayMs = 600
      const ws = await createWorkspace()
      const job = ((await (await ensure(['tool/weights'])).json()) as { id: string }).id
      await sleep(400)
      expect(await workspaceExists(ws)).toBe(false)
      await finish(job)
    })

    it('下载中途工作目录被删掉也不出错', async () => {
      delayMs = 300
      const ws = await createWorkspace()
      const job = ((await (await ensure(['tool/weights'], ws)).json()) as { id: string }).id
      expect((await fetch(`${agent.url}/workspaces/${ws}`, { method: 'DELETE' })).status).toBe(204)
      expect((await finish(job)).status).toBe('done')
    })
  })
})
