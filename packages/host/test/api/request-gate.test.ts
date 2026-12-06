import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from 'cordis'
import { createHost, type Host, type PluginDefinition } from '@cyrano/host'

// 全局门禁的接口行为：规则由插件登记，宿主在所有接口之前统一执行。

const hosts: Host[] = []
const dirs: string[] = []

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close()
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

// 登记一条“非 GET 一律拦下”的门禁，并带一个读接口和一个写接口。
const guardPlugin: PluginDefinition = {
  manifest: {
    name: 'guard',
    title: '门禁',
    version: '0.0.0',
    description: '',
    layer: 'base',
    dependencies: [],
    apiPrefixes: ['/api/guard'],
    hasClient: false,
    defaultEnabled: true,
  },
  plugin: {
    name: 'guard',
    inject: ['server', 'requestGate'],
    apply(ctx: Context) {
      ctx.requestGate.register((request) =>
        request.method !== 'GET'
          ? { code: 'blocked_by_guard', message: '被门禁拦下', details: {} }
          : null,
      )
      ctx.server.get('/api/guard/read', async (_req, res) => {
        res.status = 200
        res.json({ ok: true })
      })
      ctx.server.post('/api/guard/write', async (_req, res) => {
        res.status = 201
        res.json({ ok: true })
      })
    },
  },
}

async function start(definitions: PluginDefinition[]) {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-gate-'))
  dirs.push(dir)
  const host = await createHost({ dataDir: dir, port: 0, webDist: null, quiet: true, definitions })
  hosts.push(host)
  const request = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${host.url}${path}`, init)
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  return { host, request }
}

describe('全局请求门禁', () => {
  it('门禁拦下的请求返回 409 和门禁给出的错误', async () => {
    const { request } = await start([guardPlugin])
    expect(await request('/api/guard/write', { method: 'POST', body: '{}' })).toEqual({
      status: 409,
      body: { code: 'blocked_by_guard', message: '被门禁拦下', details: {} },
    })
  })

  it('门禁放行的请求照常处理', async () => {
    const { request } = await start([guardPlugin])
    expect(await request('/api/guard/read')).toEqual({ status: 200, body: { ok: true } })
  })

  it('不存在的接口仍然是 404，不被门禁遮住', async () => {
    const { request } = await start([guardPlugin])
    const response = await request('/api/guard/nowhere', { method: 'POST', body: '{}' })
    expect(response.status).toBe(404)
    expect(response.body.code).toBe('not_found')
  })

  it('请求方法不对同样是 404', async () => {
    const { request } = await start([guardPlugin])
    const response = await request('/api/guard/read', { method: 'DELETE' })
    expect(response.status).toBe(404)
  })

  it('登记门禁的插件关闭后，规则随之撤销', async () => {
    const other: PluginDefinition = {
      manifest: { ...guardPlugin.manifest, name: 'other', apiPrefixes: ['/api/other'] },
      plugin: {
        name: 'other',
        inject: ['server'],
        apply(ctx: Context) {
          ctx.server.post('/api/other/write', async (_req, res) => {
            res.status = 201
            res.json({ ok: true })
          })
        },
      },
    }
    const { host, request } = await start([guardPlugin, other])
    expect((await request('/api/other/write', { method: 'POST', body: '{}' })).status).toBe(409)
    await host.runtime.setEnabled('guard', false)
    expect((await request('/api/other/write', { method: 'POST', body: '{}' })).status).toBe(201)
  })
})
