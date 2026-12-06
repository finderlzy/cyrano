// 给推理、训练用的服务：更新和读取上次选择、取参考音频和模型的文件位置、直接登记参考音频。
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeWeights, makeWav, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let reference: { id: number }
let model: { id: number }
beforeEach(async () => {
  h = await startHarness()
  character = (await h.send('POST', '/api/characters', { name: '小明', language: 'zh' })).body
  reference = (
    await h.form('POST', '/api/gsv/references', { characterId: String(character.id), file: makeWav(5), text: '你好' })
  ).body
  model = (
    await h.form('POST', '/api/gsv/models', { characterId: String(character.id), name: 'm', ...fakeWeights(h, 'm') })
  ).body
})
afterEach(async () => {
  await h.close()
})

const lastUsed = async (id = character.id) => (await h.request(`/api/gsv/last-used?characterId=${id}`)).body

describe('GET /api/gsv/last-used', () => {
  it('没记过时两项都是 null', async () => {
    expect(await lastUsed()).toEqual({ modelId: null, referenceId: null })
  })

  it('更新上次选择后前端读得到；只传一项，另一项不动', async () => {
    const reply = await h.send('POST', '/api/character-probe/last', {
      characterId: character.id,
      modelId: model.id,
      referenceId: reference.id,
    })
    expect(reply.status).toBe(200)
    expect(await lastUsed()).toEqual({ modelId: model.id, referenceId: reference.id })
    const ref2 = (
      await h.form('POST', '/api/gsv/references', { characterId: String(character.id), file: makeWav(4), text: '第二条' })
    ).body
    await h.send('POST', '/api/character-probe/last', { characterId: character.id, referenceId: ref2.id })
    expect(await lastUsed()).toEqual({ modelId: model.id, referenceId: ref2.id })
  })

  it('不属于该角色的模型或参考音频：422，不改动', async () => {
    const other = (await h.send('POST', '/api/characters', { name: '别人', language: 'zh' })).body
    const foreign = (
      await h.form('POST', '/api/gsv/references', { characterId: String(other.id), file: makeWav(4), text: '嗨' })
    ).body
    const reply = await h.send('POST', '/api/character-probe/last', { characterId: character.id, referenceId: foreign.id })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('not_owned_by_character')
    const missing = await h.send('POST', '/api/character-probe/last', { characterId: character.id, modelId: 999 })
    expect(missing.status).toBe(422)
    expect(await lastUsed()).toEqual({ modelId: null, referenceId: null })
  })

  it('characterId 不对：缺了或不是正整数 400，角色不存在 404', async () => {
    expect((await h.request('/api/gsv/last-used')).status).toBe(400)
    expect((await h.request('/api/gsv/last-used?characterId=abc')).status).toBe(400)
    const missing = await h.request('/api/gsv/last-used?characterId=999')
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('character_not_found')
  })
})

describe('给其他插件用的服务', () => {
  it('能取到参考音频和模型的文件位置，取不到返回空', async () => {
    const ref = (await h.request(`/api/character-probe/reference/${reference.id}`)).body
    expect(ref).toMatchObject({ id: reference.id, text: '你好', duration: 5, characterId: character.id })
    expect(existsSync(ref.path)).toBe(true)
    const mod = (await h.request(`/api/character-probe/model/${model.id}`)).body
    expect(mod).toMatchObject({ id: model.id, version: 'v2Pro' })
    expect((await h.request('/api/character-probe/model/999')).body).toBeNull()
  })

  it('直接登记参考音频：同样检查时长，move 会拿走临时文件', async () => {
    const file = join(h.root, 'tmp.wav')
    writeFileSync(file, makeWav(6))
    const ok = await h.send('POST', '/api/character-probe/add-reference', {
      characterId: character.id,
      file,
      text: '服务登记',
      transfer: 'move',
    })
    expect(ok.status).toBe(201)
    expect(ok.body).toMatchObject({ source: 'upload', duration: 6, language: 'zh' })
    expect(existsSync(file)).toBe(false)
    writeFileSync(file, makeWav(1))
    const bad = await h.send('POST', '/api/character-probe/add-reference', { characterId: character.id, file, text: '太短' })
    expect(bad.status).toBe(422)
    expect(existsSync(file)).toBe(true)
  })

  it('插件作为基础服务列出，依赖数据库、GSV 适配和角色', async () => {
    const plugins = (await h.request('/api/plugins')).body
    expect(plugins.find((item: { name: string }) => item.name === 'gsv-model')).toMatchObject({
      layer: 'base',
      enabled: true,
      running: true,
      dependencies: ['database', 'gsv', 'character'],
    })
    expect((await h.request('/api/bootstrap')).body.plugins).toContain('gsv-model')
  })

  it('插件关掉后，三个前缀的接口都返回 409 plugin_disabled 并带插件名', async () => {
    await h.send('PATCH', '/api/plugins/gsv-model', { enabled: false })
    for (const path of ['/api/gsv/models/1', '/api/gsv/references/1/audio', '/api/gsv/last-used?characterId=1']) {
      const reply = await h.request(path)
      expect(reply.status, path).toBe(409)
      expect(reply.body).toEqual({ code: 'plugin_disabled', message: expect.any(String), details: { plugin: 'gsv-model' } })
    }
  })
})
