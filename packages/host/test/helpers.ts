import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'

export interface TestHost {
  host: Host
  dir: string
  request(path: string, init?: RequestInit): Promise<{ status: number; body: any; headers: Headers }>
  close(): Promise<void>
}

export async function makeTestHost(): Promise<TestHost> {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-api-'))
  const host = await createHost({
    rootDir: dir,
    dataDir: dir,
    port: 0,
    webDist: null,
    quiet: true,
    // 这些测试不关心环境本身，给一个已经就绪的，免得环境未就绪的门禁拦住它们要测的接口。
    definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), enableDemo: true }),
  })
  return {
    host,
    dir,
    async request(path, init = {}) {
      const headers = new Headers(init.headers)
      if (init.body !== undefined && !headers.has('content-type')) {
        headers.set('content-type', 'application/json')
      }
      const response = await fetch(`${host.url}${path}`, { ...init, headers })
      const text = await response.text()
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        headers: response.headers,
      }
    },
    async close() {
      await host.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
