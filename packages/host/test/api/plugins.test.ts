import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTestHost, type TestHost } from '../helpers'

let test: TestHost

beforeEach(async () => {
  test = await makeTestHost()
})

afterEach(async () => {
  await test.close()
})

describe('插件接口', () => {
  it('宿主按数据目录定位运行时路径', () => {
    expect(test.host.paths.data).toBe(resolve(test.dir))
  })

  it('列出全部插件', async () => {
    const response = await test.request('/api/plugins')
    expect(response.status).toBe(200)
    expect(Array.isArray(response.body)).toBe(true)
    const names = response.body.map((plugin: { name: string }) => plugin.name)
    expect(names).toEqual([
      'database', 'compute', 'rvc', 'rvc-model', 'rvc-training', 'rvc-inference', 'environment', 'gsv', 'gsv-optimize', 'task', 'character', 'gsv-model', 'inference', 'speed',
      'dataset', 'separate', 'dereverb', 'slice', 'asr', 'training', 'dubbing', 'subtitle-srt', 'dubbing-script', 'dubbing-gsv', 'dubbing-asr', 'dubbing-rvc', 'plugin-manager', 'settings', 'demo',
    ])
    const demo = response.body.find((plugin: { name: string }) => plugin.name === 'demo')
    expect(demo).toMatchObject({
      name: 'demo',
      title: '示例插件',
      layer: 'feature',
      enabled: true,
      running: true,
      dependencies: ['database'],
    })
    expect(typeof demo.description).toBe('string')
  })

  it('列出关闭某个插件会连带停下哪些插件', async () => {
    const response = await test.request('/api/plugins/database/dependents')
    expect(response.status).toBe(200)
    expect(response.body).toEqual([
      'rvc-training', 'rvc-inference', 'dubbing-rvc', 'rvc-model', 'speed', 'inference', 'separate', 'dereverb', 'slice', 'dubbing-asr', 'asr', 'training', 'dataset', 'subtitle-srt', 'dubbing-script', 'dubbing-gsv', 'dubbing', 'task', 'gsv-model', 'character', 'demo',
    ])
  })

  it('查询不存在插件的连带影响返回 404', async () => {
    const response = await test.request('/api/plugins/nope/dependents')
    expect(response.status).toBe(404)
    expect(response.body).toEqual({
      code: 'plugin_not_found',
      message: expect.stringContaining('nope'),
      details: {},
    })
  })

  it('关闭插件后接口返回 409 plugin_disabled', async () => {
    const disabled = await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(disabled.status).toBe(200)
    expect(disabled.body).toMatchObject({ name: 'demo', enabled: false, running: false })

    const response = await test.request('/api/demo/notes')
    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      code: 'plugin_disabled',
      message: expect.stringContaining('demo'),
      details: { plugin: 'demo' },
    })
  })

  it('重新启用插件后接口恢复', async () => {
    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    const enabled = await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(enabled.status).toBe(200)
    expect(enabled.body).toMatchObject({ name: 'demo', enabled: true, running: true })
    expect((await test.request('/api/demo/notes')).status).toBe(200)
  })

  it('关闭基础插件会连带关闭依赖它的插件', async () => {
    const disabled = await test.request('/api/plugins/database', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(disabled.status).toBe(200)

    const plugins = await test.request('/api/plugins')
    expect(
      plugins.body.map((plugin: { name: string; enabled: boolean }) => [plugin.name, plugin.enabled]),
    ).toEqual([
      ['database', false],
      ['compute', true],
      ['rvc', true],
      ['rvc-model', false],
      ['rvc-training', false],
      ['rvc-inference', false],
      ['environment', true],
      ['gsv', true],
      ['gsv-optimize', true],
      ['task', false],
      ['character', false],
      ['gsv-model', false],
      ['inference', false],
      ['speed', false],
      ['dataset', false],
      ['separate', false],
      ['dereverb', false],
      ['slice', false],
      ['asr', false],
      ['training', false],
      ['dubbing', false],
      ['subtitle-srt', false],
      ['dubbing-script', false],
      ['dubbing-gsv', false],
      ['dubbing-asr', false],
      ['dubbing-rvc', false],
      ['plugin-manager', true],
      ['settings', true],
      ['demo', false],
    ])
    expect((await test.request('/api/demo/notes')).status).toBe(409)
  })

  it('依赖未启用时启用插件返回 409 并列出缺的插件', async () => {
    await test.request('/api/plugins/database', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    const response = await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      code: 'plugin_dependency_disabled',
      message: expect.stringContaining('database'),
      details: { plugins: ['database'] },
    })
  })

  it('PATCH 的 enabled 不是布尔值时返回 400', async () => {
    const response = await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: 'yes' }),
    })
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ code: 'invalid_request', details: {} })
  })

  it('请求体不是合法 JSON 时返回 400', async () => {
    const response = await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: '{ nope',
    })
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ code: 'invalid_json', details: {} })
  })

  it('操作不存在的插件返回 404', async () => {
    const response = await test.request('/api/plugins/nope', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(response.status).toBe(404)
    expect(response.body).toMatchObject({ code: 'plugin_not_found', details: {} })
  })

  it('关闭插件管理后这组接口随之消失', async () => {
    const disabled = await test.request('/api/plugins/plugin-manager', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(disabled.status).toBe(200)

    const response = await test.request('/api/plugins')
    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      code: 'plugin_disabled',
      message: expect.stringContaining('plugin-manager'),
      details: { plugin: 'plugin-manager' },
    })
  })

  it('未知接口返回统一格式的 404', async () => {
    const response = await test.request('/api/nope')
    expect(response.status).toBe(404)
    expect(response.body).toEqual({
      code: 'not_found',
      message: '接口不存在',
      details: {},
    })
  })

  it('关闭示例插件后它的数据库连接也释放', async () => {
    // 任务队列、角色、GSV 与 RVC 模型、推理、数据集、训练、配音插件各持有一条连接。
    expect(test.host.ctx.database.openConnections).toBe(11)

    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(test.host.ctx.database.openConnections).toBe(10)

    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(test.host.ctx.database.openConnections).toBe(11)
  })

  it('开关写入插件配置文件', async () => {
    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    const config = JSON.parse(await readFile(join(test.dir, 'plugins.json'), 'utf8'))
    expect(config.plugins.demo).toEqual({ enabled: false })

    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    const next = JSON.parse(await readFile(join(test.dir, 'plugins.json'), 'utf8'))
    expect(next.plugins.demo).toEqual({ enabled: true })
  })
})
