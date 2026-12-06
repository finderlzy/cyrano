import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from 'cordis'
import { builtinPlugins, createHost, type Host, type PluginDefinition } from '@cyrano/host'

const hosts: Host[] = []
const dirs: string[] = []

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close()
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

// 一个登记了指定接口的插件，清单只声明 /api/bad。
function badPlugin(route: string, defaultEnabled: boolean): PluginDefinition {
  return {
    manifest: {
      name: 'bad',
      title: '坏插件',
      version: '0.0.0',
      description: '',
      layer: 'feature',
      dependencies: [],
      apiPrefixes: ['/api/bad'],
      hasClient: false,
      defaultEnabled,
    },
    plugin: {
      name: 'bad',
      inject: ['server'],
      apply(ctx: Context) {
        ctx.server.get(route, async (_req, res) => {
          res.status = 204
        })
      },
    },
  }
}

async function makeHost(definitions: PluginDefinition[]): Promise<{ host: Host; url: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-routes-'))
  dirs.push(dir)
  const host = await createHost({
    dataDir: dir,
    port: 0,
    webDist: null,
    quiet: true,
    definitions,
  })
  hosts.push(host)
  return { host, url: host.url }
}

async function request(url: string, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  if (init?.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(`${url}${path}`, { ...init, headers })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

describe('插件接口前缀校验', () => {
  it('接口落在声明前缀外时，插件启动失败', async () => {
    const { host, url } = await makeHost([
      ...builtinPlugins,
      badPlugin('/api/other/thing', true),
    ])

    const bad = host.runtime.list().find((plugin) => plugin.name === 'bad')
    expect(bad).toMatchObject({ enabled: false, running: false })
    expect((await request(url, '/api/other/thing')).status).toBe(404)
  })

  it('接口落在声明前缀外时，手动启用返回 500 并说明插件和接口', async () => {
    const { url } = await makeHost([
      ...builtinPlugins,
      badPlugin('/api/other/thing', false),
    ])

    const response = await request(url, '/api/plugins/bad', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(response.status).toBe(500)
    expect(response.body).toMatchObject({
      code: 'plugin_start_failed',
      details: { plugin: 'bad', reason: expect.stringContaining('/api/other/thing') },
    })
    expect(response.body.details.reason).toContain('bad')
    expect(response.body.details.reason).toContain('前缀')
    expect((await request(url, '/api/other/thing')).status).toBe(404)
  })
})
