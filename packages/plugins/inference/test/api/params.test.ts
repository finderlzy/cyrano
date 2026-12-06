// 推理参数扩展点，用语速插件证明它成立（docs/api.md 第 7 节、docs/plugins.md 第 5 节）：
// 开着时参数列表里有它、传它的值能合成、不传按它的默认值；
// 关掉后参数列表里没有它，传它的参数返回 422，合成按 GSV 的默认值进行。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { prepare, startHarness, type Harness } from './helpers'

let h: Harness
let ids: { characterId: number; modelId: number; referenceId: number }
beforeEach(async () => {
  h = await startHarness()
  const { character, reference, model } = await prepare(h)
  ids = { characterId: character.id, modelId: model.id, referenceId: reference.id }
})
afterEach(async () => {
  await h.close()
})

const speedParam = {
  name: 'speed',
  title: '语速',
  type: 'number',
  min: 0.6,
  max: 1.65,
  step: 0.05,
  default: 1,
  plugin: 'speed',
}

describe('GET /api/gsv/inferences/params', () => {
  it('列出已启用的调参插件声明的参数、取值范围和默认值', async () => {
    const reply = await h.request('/api/gsv/inferences/params')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual([expect.objectContaining(speedParam)])
    expect(typeof reply.body[0].description).toBe('string')
  })
})

describe('语速插件开着', () => {
  it('传了语速：GSV 按这个语速合成；记录里存着传的值', async () => {
    const record = await h.infer({ ...ids, text: '快一点', params: { speed: 1.3 } })
    expect(record.params).toEqual({ speed: 1.3 })
    await h.waitTask(record.taskId)
    expect((await h.audio(record.id)).request.speed_factor).toBe(1.3)
  })

  it('没传语速：按插件声明的默认值合成，记录里不写', async () => {
    const record = await h.infer({ ...ids, text: '原速' })
    expect(record.params).toEqual({})
    await h.waitTask(record.taskId)
    expect((await h.audio(record.id)).request.speed_factor).toBe(1)
  })

  it('超出范围：422 invalid_parameter；不认识的参数：422 unknown_parameter', async () => {
    const tooFast = await h.send('POST', '/api/gsv/inferences', { ...ids, text: '你好', params: { speed: 2 } })
    expect(tooFast.status).toBe(422)
    expect(tooFast.body.code).toBe('invalid_parameter')
    const unknown = await h.send('POST', '/api/gsv/inferences', { ...ids, text: '你好', params: { pitch: 1 } })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('unknown_parameter')
    expect((await h.request('/api/gsv/inferences')).body.total).toBe(0)
  })
})

describe('语速插件关掉', () => {
  beforeEach(async () => {
    expect((await h.setPlugin('speed', false)).status).toBe(200)
  })

  it('参数列表里没有它', async () => {
    expect((await h.request('/api/gsv/inferences/params')).body).toEqual([])
  })

  it('再传语速：422 unknown_parameter，不留记录', async () => {
    const reply = await h.send('POST', '/api/gsv/inferences', { ...ids, text: '你好', params: { speed: 1.2 } })
    expect(reply.status).toBe(422)
    expect(reply.body).toMatchObject({ code: 'unknown_parameter', details: { unknown: ['speed'] } })
    expect((await h.request('/api/gsv/inferences')).body.total).toBe(0)
  })

  it('不传参数照常合成，语速不传给 GSV，由它取默认值', async () => {
    const record = await h.infer({ ...ids, text: '默认' })
    expect((await h.waitTask(record.taskId)).status).toBe('succeeded')
    expect((await h.audio(record.id)).request).not.toHaveProperty('speed_factor')
  })

  it('开回来后又能用', async () => {
    expect((await h.setPlugin('speed', true)).status).toBe(200)
    expect((await h.request('/api/gsv/inferences/params')).body).toEqual([expect.objectContaining(speedParam)])
    const record = await h.infer({ ...ids, text: '又能用了', params: { speed: 0.8 } })
    await h.waitTask(record.taskId)
    expect((await h.audio(record.id)).request.speed_factor).toBe(0.8)
  })
})

describe('排队期间语速插件被关掉', () => {
  it('记录里存的语速被忽略，按 GSV 的默认值合成', async () => {
    const character = await h.character('另一个')
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const first = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '一' })
    const second = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '二', params: { speed: 1.4 } })
    await h.setPlugin('speed', false)
    await h.waitTask(first.taskId)
    expect((await h.waitTask(second.taskId)).status).toBe('succeeded')
    expect((await h.audio(second.id)).request).not.toHaveProperty('speed_factor')
    expect((await h.request(`/api/gsv/inferences/${second.id}`)).body.params).toEqual({ speed: 1.4 })
  })
})

describe('推理插件关掉', () => {
  it('语速插件挂在它的扩展点上，随之停下', async () => {
    await h.setPlugin('inference', false)
    const plugins = (await h.request('/api/plugins')).body as Array<{ name: string; enabled: boolean }>
    expect(plugins.find((plugin) => plugin.name === 'speed')).toMatchObject({ enabled: false })
    expect((await h.request('/api/plugins/inference/dependents')).status).toBe(200)
  })
})
