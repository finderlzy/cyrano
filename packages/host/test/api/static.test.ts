import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHost, type Host } from '@cyrano/host'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function makeProductionHost(): Promise<{ host: Host; webDist: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-static-'))
  const webDist = join(dir, 'dist')
  await mkdir(webDist, { recursive: true })
  await writeFile(join(webDist, 'index.html'), '<!doctype html><title>Cyrano</title>', 'utf8')

  const host = await createHost({
    dataDir: join(dir, 'data'),
    port: 0,
    webDist,
    quiet: true,
  })
  cleanups.push(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { host, webDist }
}

describe('生产模式', () => {
  it('页面回退到前端入口，未知接口仍返回 JSON 404', async () => {
    const { host } = await makeProductionHost()

    const page = await fetch(`${host.url}/demo`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(await page.text()).toContain('Cyrano')

    const missing = await fetch(`${host.url}/api/nope`)
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/json')
    expect(await missing.json()).toEqual({
      code: 'not_found',
      message: '接口不存在',
      details: {},
    })

    const wrongMethod = await fetch(`${host.url}/api/nope`, { method: 'POST' })
    expect(wrongMethod.status).toBe(404)
  })
})
