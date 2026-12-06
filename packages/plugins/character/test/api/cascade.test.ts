// 删除角色要连带删掉别的插件的数据（GSV 的模型和参考音频、数据集、推理记录等）：
// 这里用一个测试插件当“别的插件”，检查连带删除的协作办法——全成或不动、登记可撤销、占用时 409。
import { existsSync } from 'node:fs'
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
  h.probe.records.set(character.id, ['数据集 1', '推理记录 1'])
})
afterEach(async () => {
  await h.close()
})

const characterDir = () => join(h.dataDir, 'gsv', String(character.id))
const intact = async () => {
  expect((await h.request(`/api/characters/${character.id}`)).status).toBe(200)
  expect((await h.request(`/api/gsv/references?characterId=${character.id}`)).body).toHaveLength(1)
  expect((await h.request(`/api/gsv/models?characterId=${character.id}`)).body).toHaveLength(1)
  expect((await h.request(`/api/gsv/references/${reference.id}/audio`)).body).toEqual(makeWav(5))
  const files = (await h.request(`/api/character-probe/model/${model.id}`)).body
  expect(existsSync(files.gptPath)).toBe(true)
  expect(existsSync(files.sovitsPath)).toBe(true)
  expect(h.probe.records.get(character.id)).toEqual(['数据集 1', '推理记录 1'])
}

describe('删除角色：连带删除', () => {
  it('GSV 的参考音频和模型、别的插件的数据全部删掉，文件也不留', async () => {
    const reply = await h.send('DELETE', `/api/characters/${character.id}`)
    expect(reply.status).toBe(204)
    expect((await h.request(`/api/characters/${character.id}`)).status).toBe(404)
    expect((await h.request(`/api/gsv/references/${reference.id}/audio`)).status).toBe(404)
    expect((await h.request(`/api/gsv/models/${model.id}`, { method: 'PATCH' })).status).toBe(404)
    expect(h.probe.records.has(character.id)).toBe(false)
    expect(existsSync(characterDir())).toBe(false)
    // 先检查，再暂存，最后确认。
    expect(h.probe.events).toEqual([`check:character:${character.id}`, `stage:${character.id}`, `commit:${character.id}`])
  })

  it('不波及别的角色', async () => {
    const other = (await h.send('POST', '/api/characters', { name: '别人', language: 'zh' })).body
    const ref = (
      await h.form('POST', '/api/gsv/references', { characterId: String(other.id), file: makeWav(4), text: '嗨' })
    ).body
    await h.send('DELETE', `/api/characters/${character.id}`)
    expect((await h.request(`/api/gsv/references/${ref.id}/audio`)).body).toEqual(makeWav(4))
  })

  it('别的插件检查不通过（例如被任务占用）：409，整体不动', async () => {
    h.probe.blocked.add(`character:${character.id}`)
    const reply = await h.send('DELETE', `/api/characters/${character.id}`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('resource_in_use')
    await intact()
    expect(h.probe.events).toEqual([`check:character:${character.id}`])
  })

  it('别的插件暂存时失败：500，整体不动，不留半截', async () => {
    h.probe.failStage = true
    const reply = await h.send('DELETE', `/api/characters/${character.id}`)
    expect(reply.status).toBe(500)
    expect(reply.body.code).toBe('internal_error')
    await intact()
    h.probe.failStage = false
    // 故障排除后还能正常删。
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
  })

  it('参与者的登记随它所在的插件撤销：它关掉后不再参与，也不再拦着', async () => {
    h.probe.blocked.add(`character:${character.id}`)
    await h.send('PATCH', '/api/plugins/character-probe', { enabled: false })
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
    expect(h.probe.events).toEqual([])
    expect(h.probe.records.get(character.id)).toEqual(['数据集 1', '推理记录 1'])
  })

  it('GSV 模型插件关着时删掉的角色：它再启动时清掉留下的模型和参考音频', async () => {
    await h.send('PATCH', '/api/plugins/gsv-model', { enabled: false })
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
    expect(existsSync(characterDir())).toBe(true)
    await h.send('PATCH', '/api/plugins/gsv-model', { enabled: true })
    expect(existsSync(characterDir())).toBe(false)
  })
})

describe('删除角色下面的单项：参与者只做检查', () => {
  it('删参考音频、删模型会让参与者检查，但不会让它们删数据', async () => {
    await h.send('DELETE', `/api/gsv/references/${reference.id}`)
    await h.send('DELETE', `/api/gsv/models/${model.id}`)
    expect(h.probe.events).toEqual([`check:reference:${reference.id}`, `check:model:${model.id}`])
    expect(h.probe.records.get(character.id)).toEqual(['数据集 1', '推理记录 1'])
  })
})
