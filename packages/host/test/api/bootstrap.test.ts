import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTestHost, type TestHost } from '../helpers'

let test: TestHost

beforeEach(async () => {
  test = await makeTestHost()
})

afterEach(async () => {
  await test.close()
})

describe('界面装载清单', () => {
  it('返回已启用且带界面的插件，并禁止缓存', async () => {
    const response = await test.request('/api/bootstrap')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ plugins: ['rvc-model', 'rvc-training', 'rvc-inference', 'environment', 'task', 'character', 'gsv-model', 'inference', 'speed', 'dataset', 'training', 'dubbing', 'subtitle-srt', 'dubbing-gsv', 'dubbing-asr', 'dubbing-rvc', 'plugin-manager', 'settings', 'demo'] })
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('关闭示例插件后不再列出它', async () => {
    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    const response = await test.request('/api/bootstrap')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ plugins: ['rvc-model', 'rvc-training', 'rvc-inference', 'environment', 'task', 'character', 'gsv-model', 'inference', 'speed', 'dataset', 'training', 'dubbing', 'subtitle-srt', 'dubbing-gsv', 'dubbing-asr', 'dubbing-rvc', 'plugin-manager', 'settings'] })
  })

  it('设置插件没有接口，关闭后清单里不再有它，别的插件不受影响', async () => {
    const before = await test.request('/api/bootstrap')
    expect(before.body.plugins).toContain('settings')
    const closed = await test.request('/api/plugins/settings', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({ name: 'settings', enabled: false, running: false })
    const after = await test.request('/api/bootstrap')
    expect(after.body.plugins).toEqual(before.body.plugins.filter((name: string) => name !== 'settings'))
    // 它没有依赖的人，关掉不连带停下别的。
    expect((await test.request('/api/plugins/settings/dependents')).body).toEqual([])
  })

  it('关闭插件管理插件后清单仍可用', async () => {
    await test.request('/api/plugins/plugin-manager', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    const response = await test.request('/api/bootstrap')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ plugins: ['rvc-model', 'rvc-training', 'rvc-inference', 'environment', 'task', 'character', 'gsv-model', 'inference', 'speed', 'dataset', 'training', 'dubbing', 'subtitle-srt', 'dubbing-gsv', 'dubbing-asr', 'dubbing-rvc', 'settings', 'demo'] })
  })
})
