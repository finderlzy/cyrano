// 计算端的口令：地址怎么拆、请求带不带口令头、错误和状态里有没有口令、状态怎么区分三种情况。
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAgent, type Agent } from '@cyrano/compute-agent'
import { ComputeClient, parseComputeAddress } from '../../src/client'

const TOKEN = 'tok-9f8e7d'
let root: string
let agent: Agent

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-access-'))
  agent = await startAgent({
    host: '127.0.0.1',
    port: 0,
    workDir: join(root, 'work'),
    cacheDir: join(root, 'cache'),
    environments: {},
    gpu: false,
    token: TOKEN,
  })
})

afterEach(async () => {
  await agent.close()
  await rm(root, { recursive: true, force: true })
})

describe('地址解析', () => {
  it('# 后面是口令，去掉后剩下真正的地址', () => {
    expect(parseComputeAddress('https://a.trycloudflare.com#abc-123')).toEqual({ url: 'https://a.trycloudflare.com', token: 'abc-123' })
  })
  it('没有 # 就没有口令；空口令也算没有', () => {
    expect(parseComputeAddress('http://127.0.0.1:3300')).toEqual({ url: 'http://127.0.0.1:3300', token: null })
    expect(parseComputeAddress('http://127.0.0.1:3300#')).toEqual({ url: 'http://127.0.0.1:3300', token: null })
  })
  it('去掉首尾空白和地址末尾的斜杠', () => {
    expect(parseComputeAddress('  https://a.example/#x \n')).toEqual({ url: 'https://a.example', token: 'x' })
  })
})

describe('带口令访问', () => {
  it('口令对：连上，状态里有口令通过的标记但没有口令', async () => {
    const client = new ComputeClient({ url: `${agent.url}#${TOKEN}` })
    const status = await client.refresh()
    expect(status).toMatchObject({ reachable: true, access: 'ok', url: agent.url })
    expect(JSON.stringify(status)).not.toContain(TOKEN)
    expect(client.url).toBe(agent.url)
    // 后面的请求也带口令。
    await client.withWorkspace(async () => undefined)
  })

  it('没给口令：连不上，说明是缺口令', async () => {
    const status = await new ComputeClient({ url: agent.url }).refresh()
    expect(status).toMatchObject({ reachable: false, access: 'required', error: '计算端需要口令' })
  })

  it('口令不对：连不上，说明是口令不对，错误里没有口令', async () => {
    const status = await new ComputeClient({ url: `${agent.url}#wrong-token` }).refresh()
    expect(status).toMatchObject({ reachable: false, access: 'denied', error: '计算端的口令不对' })
    expect(JSON.stringify(status)).not.toContain('wrong-token')
  })

  it('完全连不上：access 为空，错误信息里没有口令', async () => {
    const status = await new ComputeClient({ url: `http://127.0.0.1:1#${TOKEN}` }).refresh()
    expect(status).toMatchObject({ reachable: false, access: null })
    expect(JSON.stringify(status)).not.toContain(TOKEN)
  })

  it('口令错时别的请求报 401，错误里没有口令', async () => {
    const client = new ComputeClient({ url: `${agent.url}#bad-token` })
    const failure = await client.withWorkspace(async () => undefined).catch((error: Error) => error)
    expect(failure).toMatchObject({ details: { status: 401, code: 'unauthorized' } })
    expect(JSON.stringify([(failure as Error).message, (failure as unknown as { details: unknown }).details])).not.toContain('bad-token')
  })

  it('常驻进程：转发地址不带口令，口令在 handle.headers 里；不带头被拒，转发给进程时去掉口令头', async () => {
    await agent.close()
    const dir = join(root, 'envs', 'tool')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    const python = join(dir, 'bin', 'python')
    writeFileSync(python, `#!/bin/sh\nwhile [ "\${1#-}" != "$1" ]; do shift; done\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
    chmodSync(python, 0o755)
    writeFileSync(
      join(dir, 'serve.js'),
      `require('node:http').createServer((req, res) => res.end('auth=' + (req.headers.authorization ?? 'none'))).listen(Number(process.argv[2]), '127.0.0.1')`,
    )
    agent = await startAgent({
      host: '127.0.0.1',
      port: 0,
      workDir: join(root, 'work'),
      cacheDir: join(root, 'cache'),
      environments: { tool: { python, root: dir } },
      gpu: false,
      token: TOKEN,
      idleSweepMs: 50,
    })
    const client = new ComputeClient({ url: `${agent.url}#${TOKEN}` })
    await client.refresh()
    const handle = await client.ensureService({
      name: 'echo',
      environment: 'tool',
      script: { builtin: 'serve.js' },
      args: ['{{port}}'],
      readyPath: '/',
      idleMs: 60_000,
    })
    try {
      expect(handle.url).not.toContain(TOKEN)
      expect(handle.headers).toEqual({ authorization: `Bearer ${TOKEN}` })
      const bare = await fetch(`${handle.url}/x`)
      expect(bare.status).toBe(401)
      const ok = await fetch(`${handle.url}/x`, { headers: handle.headers })
      expect(await ok.text()).toBe('auth=none')
    } finally {
      await client.stopService('echo')
    }
  })
})
