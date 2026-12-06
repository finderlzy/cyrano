// 对着 docs/api.md 第 4 节：角色的增删改查和通用约定（状态码、错误形状、插件开关、环境门禁）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeWeights, makeWav, startHarness, type Harness } from './helpers'

let h: Harness
beforeEach(async () => {
  h = await startHarness()
})
afterEach(async () => {
  await h.close()
})

const create = async (body: Record<string, unknown> = { name: '小明', language: 'zh' }) => {
  const reply = await h.send('POST', '/api/characters', body)
  expect(reply.status).toBe(201)
  return reply.body
}

describe('POST /api/characters', () => {
  it('新建：返回 201 和新资源，只有名字、语言、备注；备注默认空', async () => {
    const reply = await h.send('POST', '/api/characters', { name: '小明', language: 'zh' })
    expect(reply.status).toBe(201)
    expect(reply.body).toEqual({
      id: expect.any(Number),
      name: '小明',
      language: 'zh',
      note: '',
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/),
    })
  })

  it('名字可以重复，各有各的编号', async () => {
    const a = await create()
    const b = await create()
    expect(a.id).not.toBe(b.id)
  })

  it('可以带备注，日语也行', async () => {
    const character = await create({ name: 'いろは', language: 'ja', note: '番剧角色' })
    expect(character).toMatchObject({ language: 'ja', note: '番剧角色' })
  })

  it.each([
    ['缺名字', { language: 'zh' }],
    ['名字全是空白', { name: '   ', language: 'zh' }],
    ['名字不是字符串', { name: 3, language: 'zh' }],
    ['缺语言', { name: '小明' }],
    ['备注不是字符串', { name: '小明', language: 'zh', note: 5 }],
  ])('请求格式不对返回 400：%s', async (_label, body) => {
    const reply = await h.send('POST', '/api/characters', body)
    expect(reply.status).toBe(400)
    expect(reply.body).toEqual({ code: 'invalid_request', message: expect.any(String), details: {} })
  })

  it('请求体不是 JSON 返回 400', async () => {
    const reply = await h.request('/api/characters', { method: 'POST', body: '{坏的', headers: { 'content-type': 'application/json' } })
    expect(reply.status).toBe(400)
    expect(reply.body.code).toBe('invalid_json')
  })

  it('语言不是 zh 或 ja：格式对但内容不合要求，422', async () => {
    const reply = await h.send('POST', '/api/characters', { name: '小明', language: 'fr' })
    expect(reply.status).toBe(422)
    expect(reply.body).toMatchObject({ code: 'invalid_language', details: { allowed: ['zh', 'ja'] } })
    // auto 只有推理的合成语言才接受。
    expect((await h.send('POST', '/api/characters', { name: '小明', language: 'auto' })).status).toBe(422)
  })
})

describe('GET /api/characters', () => {
  it('没有角色时是空数组，有就全部返回（不分页）', async () => {
    expect(await h.request('/api/characters')).toMatchObject({ status: 200, body: [] })
    for (let i = 0; i < 25; i++) await create({ name: `角色${i}`, language: 'zh' })
    const reply = await h.request('/api/characters')
    expect(reply.status).toBe(200)
    expect(reply.body).toHaveLength(25)
    expect(reply.body[0].name).toBe('角色0')
  })
})

describe('GET /api/characters/{id}', () => {
  it('取单个', async () => {
    const character = await create()
    expect(await h.request(`/api/characters/${character.id}`)).toMatchObject({ status: 200, body: character })
  })

  it('不存在返回 404，编号写得不像编号也一样', async () => {
    for (const id of ['999', 'abc', '0', '-1', '1.5']) {
      const reply = await h.request(`/api/characters/${id}`)
      expect(reply.status, id).toBe(404)
      expect(reply.body).toEqual({ code: 'character_not_found', message: expect.any(String), details: {} })
    }
  })
})

describe('PATCH /api/characters/{id}', () => {
  it('改名字、语言、备注，其余不变', async () => {
    const character = await create({ name: '小明', language: 'zh', note: '旧' })
    const reply = await h.send('PATCH', `/api/characters/${character.id}`, { name: '小红', language: 'ja', note: '新' })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ ...character, name: '小红', language: 'ja', note: '新' })
    expect((await h.request(`/api/characters/${character.id}`)).body).toEqual(reply.body)
  })

  it('只传一部分字段，没传的不动；备注可以清空', async () => {
    const character = await create({ name: '小明', language: 'zh', note: '旧' })
    expect((await h.send('PATCH', `/api/characters/${character.id}`, { name: '小红' })).body).toMatchObject({
      name: '小红',
      language: 'zh',
      note: '旧',
    })
    expect((await h.send('PATCH', `/api/characters/${character.id}`, { note: '' })).body.note).toBe('')
  })

  it('编号等字段不能改：传了也不改', async () => {
    const character = await create()
    const reply = await h.send('PATCH', `/api/characters/${character.id}`, { createdAt: 'x', id: 99 })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual(character)
  })

  it('名字改成空返回 400，语言不合法返回 422，不存在返回 404', async () => {
    const character = await create()
    expect((await h.send('PATCH', `/api/characters/${character.id}`, { name: '' })).status).toBe(400)
    expect((await h.send('PATCH', `/api/characters/${character.id}`, { name: 5 })).status).toBe(400)
    const bad = await h.send('PATCH', `/api/characters/${character.id}`, { language: 'fr' })
    expect(bad.status).toBe(422)
    expect(bad.body.code).toBe('invalid_language')
    const missing = await h.send('PATCH', '/api/characters/999', { name: 'x' })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('character_not_found')
    // 出错的请求不留下半截修改。
    expect((await h.request(`/api/characters/${character.id}`)).body).toEqual(character)
  })
})

describe('DELETE /api/characters/{id}', () => {
  it('204，之后读不到；再删返回 404', async () => {
    const character = await create()
    const reply = await h.send('DELETE', `/api/characters/${character.id}`)
    expect(reply.status).toBe(204)
    expect(reply.body).toBeNull()
    expect((await h.request(`/api/characters/${character.id}`)).status).toBe(404)
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(404)
  })
})

describe('接口通用约定', () => {
  it('不存在的接口和不对的方法都是 404，不区分 405', async () => {
    expect((await h.request('/api/characters/1/nothing')).status).toBe(404)
    expect((await h.send('PUT', '/api/characters')).status).toBe(404)
    expect((await h.send('DELETE', '/api/characters')).status).toBe(404)
  })

  it('插件关掉后，接口返回 409 plugin_disabled 并带插件名；打开后数据还在', async () => {
    const character = await create()
    await h.send('PATCH', '/api/plugins/character', { enabled: false })
    for (const path of ['/api/characters', `/api/characters/${character.id}`]) {
      const reply = await h.request(path)
      expect(reply.status, path).toBe(409)
      expect(reply.body).toEqual({ code: 'plugin_disabled', message: expect.any(String), details: { plugin: 'character' } })
    }
    const back = await h.send('PATCH', '/api/plugins/character', { enabled: true })
    expect(back.status).toBe(200)
    expect((await h.request(`/api/characters/${character.id}`)).body).toEqual(character)
  })

  it('作为基础服务列出，只依赖数据库，带界面；关掉数据库会连带停下它', async () => {
    const plugins = (await h.request('/api/plugins')).body
    expect(plugins.find((item: { name: string }) => item.name === 'character')).toMatchObject({
      layer: 'base',
      enabled: true,
      running: true,
      dependencies: ['database'],
    })
    expect((await h.request('/api/bootstrap')).body.plugins).toContain('character')
    expect((await h.request('/api/plugins/database/dependents')).body).toContain('character')
    // GSV 模型、推理（连同挂在它上面的语速）和探针都依赖角色，所以先于它被停下。
    expect((await h.request('/api/plugins/character/dependents')).body).toEqual(
      expect.arrayContaining(['gsv-model', 'inference', 'speed', 'character-probe']),
    )
  })
})

describe('环境没装好', () => {
  beforeEach(async () => {
    await h.close()
    h = await startHarness({ environmentNotReady: true })
  })

  it('角色本身的新建、修改、删除照常（只写数据库，用不到 GSV）', async () => {
    const created = await h.send('POST', '/api/characters', { name: '小明', language: 'zh' })
    expect(created.status).toBe(201)
    expect((await h.send('PATCH', `/api/characters/${created.body.id}`, { name: '小红' })).body.name).toBe('小红')
    expect((await h.request('/api/characters')).status).toBe(200)
    expect((await h.send('DELETE', `/api/characters/${created.body.id}`)).status).toBe(204)
  })

  it('需要 GSV 的写操作（上传参考音频、导入模型）返回 409 environment_not_ready', async () => {
    const character = (await h.send('POST', '/api/characters', { name: '小明', language: 'zh' })).body
    const reference = await h.form('POST', '/api/gsv/references', { characterId: String(character.id), file: makeWav(5), text: '你好' })
    expect(reference.status).toBe(409)
    expect(reference.body.code).toBe('environment_not_ready')
    const model = await h.form('POST', '/api/gsv/models', { characterId: String(character.id), name: 'm', ...fakeWeights(h, 'm') })
    expect(model.status).toBe(409)
    expect(model.body.code).toBe('environment_not_ready')
    expect((await h.request(`/api/gsv/references?characterId=${character.id}`)).status).toBe(200)
  })
})
