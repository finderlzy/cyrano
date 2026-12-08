// 计算容器的口令认证：设了口令，除 /health 外都要带 Authorization: Bearer <口令>；没设就和以前一样。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAgent, type Agent } from '../../src/index'

const TOKEN = 'secret-token-123'
let root: string
let agent: Agent

async function start(token?: string) {
  agent = await startAgent({
    host: '127.0.0.1',
    port: 0,
    workDir: join(root, 'work'),
    cacheDir: join(root, 'cache'),
    environments: {},
    gpu: false,
    token,
  })
}

async function get(path: string, authorization?: string, method = 'GET') {
  const response = await fetch(`${agent.url}${path}`, { method, headers: authorization ? { authorization } : {} })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-auth-'))
})

afterEach(async () => {
  await agent?.close()
  await rm(root, { recursive: true, force: true })
})

describe('设了口令', () => {
  beforeEach(() => start(TOKEN))

  it('不带口令：除 /health 外都是 401，错误体格式统一', async () => {
    for (const [method, path] of [['GET', '/models'], ['POST', '/workspaces'], ['GET', '/audit'], ['GET', '/services/x/http/a']]) {
      const reply = await get(path!, undefined, method)
      expect(reply.status).toBe(401)
      expect(reply.body).toMatchObject({ code: 'unauthorized', message: '需要口令' })
    }
  })

  it('带错口令（含长度不同、格式不对）：401', async () => {
    for (const header of [`Bearer ${TOKEN}x`, 'Bearer x', 'Bearer ', TOKEN, `Basic ${TOKEN}`]) {
      const reply = await get('/models', header)
      expect(reply.status).toBe(401)
      expect(reply.body).toMatchObject({ code: 'unauthorized', message: '口令不对' })
      expect(JSON.stringify(reply.body)).not.toContain(TOKEN)
    }
  })

  it('带对口令：正常访问', async () => {
    expect((await get('/models', `Bearer ${TOKEN}`)).status).toBe(200)
    expect((await get('/workspaces/nope/files', `Bearer ${TOKEN}`)).status).toBe(404)
  })

  it('/health 不带口令：只说在线和需要口令', async () => {
    const reply = await get('/health')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ version: 1, online: true, auth: 'required' })
  })

  it('/health 口令不对：只说在线和口令不对', async () => {
    const reply = await get('/health', 'Bearer wrong')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ version: 1, online: true, auth: 'denied' })
  })

  it('/health 口令对：完整内容，并说明口令通过', async () => {
    const reply = await get('/health', `Bearer ${TOKEN}`)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ version: 1, auth: 'ok', concurrency: 1, environments: {}, services: [] })
    expect(JSON.stringify(reply.body)).not.toContain(TOKEN)
  })
})

describe('没设口令', () => {
  beforeEach(() => start())

  it('和以前一样，什么都不用带', async () => {
    expect((await get('/models')).status).toBe(200)
    const health = await get('/health')
    expect(health.status).toBe(200)
    expect(health.body.auth).toBeUndefined()
    expect(health.body.concurrency).toBe(1)
  })

  it('空口令等于没设', async () => {
    await agent.close()
    await start('')
    expect((await get('/models')).status).toBe(200)
  })
})
