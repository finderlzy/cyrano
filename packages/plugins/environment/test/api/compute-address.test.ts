// 设置页的计算端地址：保存的优先于部署时给的，清空后回到部署时给的，重启后还在；
// 口令（地址里 # 后面）能让带口令的计算端连上；口令不出现在接口响应和日志里。
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync as readSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { installFakeGsv, startFakeCompute, type FakeCompute } from '@cyrano/plugin-gsv/testing'

const TOKEN = 'tok-secret-4711'
let root: string
let plain: FakeCompute
let locked: FakeCompute
let host: Host | null
const logs: string[] = []

async function startHost(url: string) {
  host = await createHost({
    rootDir: root,
    dataDir: join(root, 'data'),
    port: 0,
    webDist: null,
    quiet: true,
    definitions: createBuiltinPlugins({ compute: { url, pollMs: 100 } }),
  })
}

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${host!.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, text, body: text ? JSON.parse(text) : null }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-address-'))
  installFakeGsv(root)
  installFakeGsv(join(root, 'second'))
  plain = await startFakeCompute(root)
  locked = await startFakeCompute(join(root, 'second'), { token: TOKEN })
  host = null
  logs.length = 0
  for (const name of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, name).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')))
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  await host?.close()
  await plain.close()
  await locked.close()
  await rm(root, { recursive: true, force: true })
})

describe('计算端地址', () => {
  it('没保存过：用部署时给的，来源是 configured', async () => {
    await startHost(plain.url)
    const reply = await call('GET', '/api/environment/compute')
    expect(reply.body).toMatchObject({ url: plain.url, hasToken: false, source: 'configured', result: 'ok' })
  })

  it('保存的地址优先，立刻生效，环境页随之刷新；清空后回到部署时给的', async () => {
    await startHost(plain.url)
    const saved = await call('PUT', '/api/environment/compute', { address: `${locked.url}#${TOKEN}` })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ url: locked.url, hasToken: true, source: 'saved', result: 'ok' })
    const env = await call('GET', '/api/environment')
    expect(env.body).toMatchObject({ status: 'ready', computeUrl: locked.url })

    const cleared = await call('PUT', '/api/environment/compute', { address: '' })
    expect(cleared.body).toMatchObject({ url: plain.url, source: 'configured', result: 'ok' })
    expect((await call('GET', '/api/environment')).body.computeUrl).toBe(plain.url)
  })

  it('保存的地址写进数据目录，重启后仍优先于部署时给的', async () => {
    await startHost(plain.url)
    await call('PUT', '/api/environment/compute', { address: `${locked.url}#${TOKEN}` })
    await host!.close()
    await startHost(plain.url)
    expect((await call('GET', '/api/environment/compute')).body).toMatchObject({ url: locked.url, source: 'saved', hasToken: true, result: 'ok' })
    const file = JSON.parse(readSync(join(root, 'data', 'plugins.json'), 'utf8'))
    expect(file.plugins.compute).toMatchObject({ enabled: true, settings: { url: `${locked.url}#${TOKEN}` } })
  })

  it('没给口令或口令不对：照样保存，并告诉用户是哪种情况', async () => {
    await startHost(plain.url)
    const missing = await call('PUT', '/api/environment/compute', { address: locked.url })
    expect(missing.body).toMatchObject({ source: 'saved', result: 'required', hasToken: false })
    const wrong = await call('PUT', '/api/environment/compute', { address: `${locked.url}#nope-nope` })
    expect(wrong.body).toMatchObject({ source: 'saved', result: 'denied', hasToken: true })
    const env = await call('GET', '/api/environment')
    expect(env.body.status).toBe('not_ready')
    expect(env.body.steps[0].error.message).toContain('口令不对')
  })

  it('连不上也保存', async () => {
    await startHost(plain.url)
    const reply = await call('PUT', '/api/environment/compute', { address: 'http://127.0.0.1:1' })
    expect(reply.body).toMatchObject({ url: 'http://127.0.0.1:1', source: 'saved', result: 'unreachable' })
  })

  it('不是 http(s) 地址：400，不保存', async () => {
    await startHost(plain.url)
    const reply = await call('PUT', '/api/environment/compute', { address: 'ftp://x#y' })
    expect(reply.status).toBe(400)
    expect((await call('GET', '/api/environment/compute')).body.source).toBe('configured')
  })

  it('口令不出现在任何接口的响应和日志里', async () => {
    await startHost(plain.url)
    const texts = [(await call('PUT', '/api/environment/compute', { address: `${locked.url}#${TOKEN}` })).text]
    await call('PUT', '/api/environment/compute', { address: `${locked.url}#${TOKEN}x` })
    texts.push((await call('GET', '/api/environment/compute')).text)
    texts.push((await call('GET', '/api/environment')).text)
    texts.push((await call('POST', '/api/environment/check')).text)
    texts.push((await call('GET', '/api/environment/models')).text)
    texts.push((await call('GET', '/api/plugins')).text)
    expect(texts.join('\n')).not.toContain(TOKEN)
    expect(logs.join('\n')).not.toContain(TOKEN)
  })
})

describe('部署时给的地址带口令', () => {
  it('带口令的计算端连得上', async () => {
    await startHost(`${locked.url}#${TOKEN}`)
    const env = await call('GET', '/api/environment')
    expect(env.body).toMatchObject({ status: 'ready', computeUrl: locked.url })
    expect(env.text).not.toContain(TOKEN)
  })

  it('不带口令连不上，环境页说明是缺口令', async () => {
    await startHost(locked.url)
    const env = await call('GET', '/api/environment')
    expect(env.body.status).toBe('not_ready')
    expect(env.body.steps[0].error.message).toContain('需要口令')
  })
})
