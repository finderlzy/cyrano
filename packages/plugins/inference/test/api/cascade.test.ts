// 删除角色时连带删掉它的推理记录和音频（docs/api.md 4.1 节）；
// 推理插件关着时删的角色，推理插件开回来时清掉留下的孤儿数据（docs/plugins.md 第 7 节）。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { prepare, startHarness, type Harness } from './helpers'

let h: Harness
beforeEach(async () => {
  h = await startHarness()
})
afterEach(async () => {
  await h.close()
})

const audioDir = (characterId: number) => join(h.dataDir, 'inferences', String(characterId))

async function synthesized() {
  const { character, reference, model } = await prepare(h)
  const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' })
  await h.waitTask(record.taskId)
  return { character, record }
}

describe('删除角色', () => {
  it('它的推理记录和音频一起删掉；别的角色的不受影响', async () => {
    const mine = await synthesized()
    const other = await h.character('别人')
    const otherRef = await h.reference(other.id)
    const otherModel = await h.model(other.id, 'o')
    const kept = await h.infer({ characterId: other.id, modelId: otherModel.id, referenceId: otherRef.id, text: '留着' })
    await h.waitTask(kept.taskId)
    expect(existsSync(audioDir(mine.character.id))).toBe(true)

    expect((await h.send('DELETE', `/api/characters/${mine.character.id}`)).status).toBe(204)
    expect((await h.request(`/api/gsv/inferences/${mine.record.id}`)).status).toBe(404)
    expect((await h.request(`/api/gsv/inferences?characterId=${mine.character.id}`)).body.total).toBe(0)
    expect(existsSync(audioDir(mine.character.id))).toBe(false)
    expect((await h.request(`/api/gsv/inferences/${kept.id}/audio`)).status).toBe(200)
    expect((await h.request('/api/gsv/inferences')).body.total).toBe(1)
  })

  it('推理任务还在跑：409 resource_in_use，什么都不动', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const record = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '你好' })
    const reply = await h.send('DELETE', `/api/characters/${character.id}`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('resource_in_use')
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).status).toBe(200)
    await h.waitTask(record.taskId)
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).status).toBe(404)
  })

  it('推理插件关着时删的角色：开回来时清掉它留下的记录和音频', async () => {
    const { character, record } = await synthesized()
    await h.setPlugin('inference', false)
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
    expect(existsSync(audioDir(character.id))).toBe(true)
    await h.setPlugin('inference', true)
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).status).toBe(404)
    expect(existsSync(audioDir(character.id))).toBe(false)
  })
})
