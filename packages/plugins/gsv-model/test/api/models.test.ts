// 对着 docs/api.md 6.1：模型的导入（版本由后端从权重识别）、修改、删除。
// GSV 用替身：权重文件里写着版本，替身按真实脚本的约定回答。
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeWeights, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
beforeEach(async () => {
  h = await startHarness()
  character = (await h.send('POST', '/api/characters', { name: '小明', language: 'zh' })).body
})
afterEach(async () => {
  await h.close()
})

const modelsDir = () => join(h.dataDir, 'gsv', String(character.id), 'models')
const filesLeft = () => (existsSync(modelsDir()) ? readdirSync(modelsDir()) : [])

const importModel = (fields: Record<string, string | Buffer | undefined>, id = character.id) =>
  h.form('POST', '/api/gsv/models', { characterId: String(id), ...fields })

const weights = (name = 'a', options = {}) => fakeWeights(h, name, options)

describe('POST /api/gsv/models：导入', () => {
  it('201：版本由后端从权重识别，来源是导入，没有训练记录，也不知道基于哪个底模（null）', async () => {
    const { gpt, sovits } = weights('a', { version: 'v2Pro' })
    const reply = await importModel({ name: '第一版', note: '外部训练', gpt, sovits })
    expect(reply.status).toBe(201)
    expect(reply.body).toEqual({
      id: expect.any(Number),
      characterId: character.id,
      name: '第一版',
      note: '外部训练',
      version: 'v2Pro',
      baseModel: null,
      source: 'imported',
      trainingId: null,
      datasetVersion: null,
      isDefault: true,
      createdAt: expect.any(String),
    })
  })

  it('一个角色的第一个模型自动成为默认；之后导入的不是', async () => {
    const first = (await importModel({ name: '一', ...weights('a') })).body
    const second = (await importModel({ name: '二', ...weights('b') })).body
    expect([first.isDefault, second.isDefault]).toEqual([true, false])
    // 别的角色各算各的。
    const other = (await h.send('POST', '/api/characters', { name: '小红', language: 'zh' })).body
    const third = (await importModel({ name: '三', ...weights('c') }, other.id)).body
    expect(third.isDefault).toBe(true)
  })

  it('v2ProPlus 也认；前端不用（也不能）自己填版本', async () => {
    const { gpt, sovits } = weights('b', { version: 'v2ProPlus' })
    const reply = await importModel({ name: 'Plus', gpt, sovits, version: 'v2Pro' })
    expect(reply.status).toBe(201)
    expect(reply.body).toMatchObject({ version: 'v2ProPlus', baseModel: null })
  })

  it('不把文件路径透给前端', async () => {
    const { gpt, sovits } = weights()
    const reply = await importModel({ name: 'x', gpt, sovits })
    expect(JSON.stringify(reply.body)).not.toContain(h.root)
  })

  it('两份权重版本不一致：422 weights_version_mismatch，什么都不留', async () => {
    const sovits = weights('s', { version: 'v2Pro' }).sovits
    const gpt = weights('g', { version: 'v1' }).gpt
    const reply = await importModel({ name: '错配', gpt, sovits })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('weights_version_mismatch')
    expect(filesLeft()).toEqual([])
    expect((await h.request(`/api/gsv/models?characterId=${character.id}`)).body).toEqual([])
  })

  it.each(['v1', 'v2', 'v4'])('不在首版支持范围内（%s）：422 unsupported_model_version', async (version) => {
    const { gpt, sovits } = weights('c', { version })
    const reply = await importModel({ name: '旧版', gpt, sovits })
    expect(reply.status).toBe(422)
    expect(reply.body).toEqual({
      code: 'unsupported_model_version',
      message: expect.stringContaining(version),
      details: { version, supported: ['v2Pro', 'v2ProPlus'] },
    })
    expect(filesLeft()).toEqual([])
  })

  it('权重文件不是权重：422 invalid_weights', async () => {
    const reply = await importModel({ name: '坏的', gpt: Buffer.from('随便什么'), sovits: Buffer.from('随便') })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('invalid_weights')
    expect(filesLeft()).toEqual([])
  })

  it('缺名字、缺任一份权重：400；角色不存在：404', async () => {
    const { gpt, sovits } = weights()
    expect((await importModel({ gpt, sovits })).status).toBe(400)
    expect((await importModel({ name: ' ', gpt, sovits })).status).toBe(400)
    expect((await importModel({ name: 'x', sovits })).status).toBe(400)
    expect((await importModel({ name: 'x', gpt })).status).toBe(400)
    const missing = await importModel({ name: 'x', gpt, sovits }, 999)
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('character_not_found')
    expect(filesLeft()).toEqual([])
  })

  it('不是表单：400', async () => {
    const reply = await h.send('POST', '/api/gsv/models', { characterId: character.id, name: 'x' })
    expect(reply.status).toBe(400)
  })

  it('导入后权重在自己的目录里，与上传时的文件无关', async () => {
    const { gpt, sovits } = weights()
    const model = (await importModel({ name: 'x', gpt, sovits })).body
    const files = (await h.request(`/api/character-probe/model/${model.id}`)).body
    expect(files.gptPath.startsWith(h.dataDir)).toBe(true)
    expect(files.sovitsPath.startsWith(h.dataDir)).toBe(true)
    expect(existsSync(files.gptPath)).toBe(true)
    expect(existsSync(files.sovitsPath)).toBe(true)
  })
})

describe('GET /api/gsv/models', () => {
  it('只列该角色的模型；不存在的角色 404', async () => {
    const other = (await h.send('POST', '/api/characters', { name: '别人', language: 'zh' })).body
    const a = (await importModel({ name: 'a', ...weights('a') })).body
    const b = (await importModel({ name: 'b', ...weights('b') })).body
    await importModel({ name: 'c', ...weights('c') }, other.id)
    const reply = await h.request(`/api/gsv/models?characterId=${character.id}`)
    expect(reply.status).toBe(200)
    expect(reply.body.map((item: { id: number }) => item.id)).toEqual([a.id, b.id])
    expect((await h.request('/api/gsv/models?characterId=999')).status).toBe(404)
  })
})

describe('PATCH /api/gsv/models/{id}', () => {
  it('改名字、备注；版本、来源这些不能改', async () => {
    const model = (await importModel({ name: '旧名', ...weights() })).body
    const reply = await h.send('PATCH', `/api/gsv/models/${model.id}`, { name: '新名', note: '备注', version: 'v2ProPlus', source: 'trained' })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ ...model, name: '新名', note: '备注' })
  })

  it('名字改成空 400；不存在 404', async () => {
    const model = (await importModel({ name: '旧名', ...weights() })).body
    expect((await h.send('PATCH', `/api/gsv/models/${model.id}`, { name: '' })).status).toBe(400)
    const missing = await h.send('PATCH', '/api/gsv/models/999', { name: 'x' })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('model_not_found')
  })
})

describe('PATCH /api/gsv/models/{id}：默认模型', () => {
  const list = async () => (await h.request(`/api/gsv/models?characterId=${character.id}`)).body as Array<{ id: number; isDefault: boolean }>

  it('isDefault 为 true：它成为默认，同角色原来的默认取消；别的角色不受影响', async () => {
    const first = (await importModel({ name: '一', ...weights('a') })).body
    const second = (await importModel({ name: '二', ...weights('b') })).body
    const other = (await h.send('POST', '/api/characters', { name: '小红', language: 'zh' })).body
    const otherModel = (await importModel({ name: '别人的', ...weights('c') }, other.id)).body

    const reply = await h.send('PATCH', `/api/gsv/models/${second.id}`, { isDefault: true })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ ...second, isDefault: true })
    expect((await list()).map((item) => [item.id, item.isDefault])).toEqual([[first.id, false], [second.id, true]])
    expect((await h.request(`/api/gsv/models?characterId=${other.id}`)).body[0]).toMatchObject({ id: otherModel.id, isDefault: true })
  })

  it('isDefault 为 false：取消默认，这个角色暂时没有默认', async () => {
    const model = (await importModel({ name: '一', ...weights('a') })).body
    const reply = await h.send('PATCH', `/api/gsv/models/${model.id}`, { isDefault: false })
    expect(reply.status).toBe(200)
    expect(reply.body.isDefault).toBe(false)
    expect((await list()).some((item) => item.isDefault)).toBe(false)
  })

  it('isDefault 不是布尔值：400；改名时不碰默认', async () => {
    const model = (await importModel({ name: '一', ...weights('a') })).body
    expect((await h.send('PATCH', `/api/gsv/models/${model.id}`, { isDefault: 'yes' })).status).toBe(400)
    const renamed = await h.send('PATCH', `/api/gsv/models/${model.id}`, { name: '改了' })
    expect(renamed.body).toMatchObject({ name: '改了', isDefault: true })
  })

  it('删掉默认模型后不自动指定新的默认', async () => {
    const first = (await importModel({ name: '一', ...weights('a') })).body
    await importModel({ name: '二', ...weights('b') })
    await h.send('DELETE', `/api/gsv/models/${first.id}`)
    expect((await list()).some((item) => item.isDefault)).toBe(false)
  })
})

describe('DELETE /api/gsv/models/{id}', () => {
  it('204：记录和权重文件一起没了；再删 404', async () => {
    const model = (await importModel({ name: 'x', ...weights() })).body
    expect(filesLeft()).toHaveLength(1)
    const reply = await h.send('DELETE', `/api/gsv/models/${model.id}`)
    expect(reply.status).toBe(204)
    expect(filesLeft()).toEqual([])
    expect((await h.request(`/api/gsv/models?characterId=${character.id}`)).body).toEqual([])
    const again = await h.send('DELETE', `/api/gsv/models/${model.id}`)
    expect(again.status).toBe(404)
    expect(again.body.code).toBe('model_not_found')
  })

  it('删掉的正是“上次使用”的模型：上次选择里的模型回到 null', async () => {
    const model = (await importModel({ name: 'x', ...weights() })).body
    await h.send('POST', '/api/character-probe/last', { characterId: character.id, modelId: model.id })
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body.modelId).toBe(model.id)
    await h.send('DELETE', `/api/gsv/models/${model.id}`)
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body.modelId).toBeNull()
  })

  it('有人占用：409，记录和权重都还在', async () => {
    const model = (await importModel({ name: 'x', ...weights() })).body
    h.probe.blocked.add(`model:${model.id}`)
    const reply = await h.send('DELETE', `/api/gsv/models/${model.id}`)
    expect(reply.status).toBe(409)
    expect(filesLeft()).toHaveLength(1)
    expect((await h.request(`/api/gsv/models?characterId=${character.id}`)).body).toHaveLength(1)
  })
})

describe('训练得到的模型由训练流程登记（没有手动接口）', () => {
  it('经服务登记后：来源是训练，带训练记录编号、底模和基于的数据集版本号；权重被移进自己的目录', async () => {
    const trained = weights('t', { version: 'v2ProPlus' })
    const gptFile = join(h.root, 'trained.ckpt')
    const sovitsFile = join(h.root, 'trained.pth')
    writeFileSync(gptFile, trained.gpt)
    writeFileSync(sovitsFile, trained.sovits)
    const reply = await h.send('POST', '/api/character-probe/trained', {
      characterId: character.id,
      name: '训练的',
      gptFile,
      sovitsFile,
      version: 'v2ProPlus',
      baseModel: 'v2ProPlus',
      trainingId: 12,
      datasetVersion: '1.1.0',
      transfer: 'move',
    })
    expect(reply.status).toBe(201)
    expect(reply.body).toMatchObject({ source: 'trained', trainingId: 12, version: 'v2ProPlus', baseModel: 'v2ProPlus', datasetVersion: '1.1.0', note: '' })
    expect(existsSync(gptFile)).toBe(false)
    const listed = (await h.request(`/api/gsv/models?characterId=${character.id}`)).body
    expect(listed).toEqual([reply.body])
    const files = (await h.request(`/api/character-probe/model/${reply.body.id}`)).body
    expect(existsSync(files.gptPath)).toBe(true)
  })

  it('默认是复制，原文件留着', async () => {
    const trained = weights('t')
    const gptFile = join(h.root, 'trained.ckpt')
    const sovitsFile = join(h.root, 'trained.pth')
    writeFileSync(gptFile, trained.gpt)
    writeFileSync(sovitsFile, trained.sovits)
    const reply = await h.send('POST', '/api/character-probe/trained', {
      characterId: character.id, name: 't', gptFile, sovitsFile, version: 'v2Pro', baseModel: 'v2Pro', trainingId: 1, datasetVersion: '1.0.0',
    })
    expect(reply.status).toBe(201)
    expect(existsSync(gptFile)).toBe(true)
  })
})
