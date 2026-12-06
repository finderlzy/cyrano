// TTS 语速：工程上一个整体的语速设置，对着 docs/api.md 第 9.1 节。
// 设置后合成出的每句按它调速；超出语速插件给的范围返回 422；不影响已生成句子的状态。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFakeTtsRequests } from '@cyrano/plugin-gsv/testing'
import { sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let characterId: number

beforeAll(async () => {
  h = await startHarness()
  characterId = (await h.character()).id
  await h.reference(characterId)
  await h.model(characterId, '语速模型')
})
afterAll(async () => {
  await h.close()
})

describe('工程语速', () => {
  it('默认为 null（原速）；可以设置、清空', async () => {
    const project = await h.createProject({ characterId })
    expect(project.speed).toBeNull()
    const set = await h.send('PATCH', `/api/dubbings/${project.id}`, { speed: 1.3 })
    expect(set.status).toBe(200)
    expect(set.body.speed).toBe(1.3)
    const cleared = await h.send('PATCH', `/api/dubbings/${project.id}`, { speed: null })
    expect(cleared.body.speed).toBeNull()
  })

  it('超出范围或不是数字返回 422 invalid_parameter', async () => {
    const project = await h.createProject({ characterId })
    for (const speed of [0.5, 1.7, 'fast']) {
      const reply = await h.send('PATCH', `/api/dubbings/${project.id}`, { speed })
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('invalid_parameter')
    }
  })

  it('合成时按设置的语速调速；没设就不带语速', async () => {
    const project = await h.createProject({ characterId })
    await h.importSrt(project.id, sampleSrt)
    await h.send('PATCH', `/api/dubbings/${project.id}`, { speed: 1.25 })
    const before = readFakeTtsRequests(h.root).length
    const reply = await h.synthesize(project.id)
    await h.waitTask(reply.body.taskId)
    const sent = readFakeTtsRequests(h.root).slice(before)
    expect(sent).toHaveLength(3)
    expect(sent.every((request) => request.speed_factor === 1.25)).toBe(true)

    const plain = await h.createProject({ characterId })
    await h.importSrt(plain.id, sampleSrt)
    const mark = readFakeTtsRequests(h.root).length
    const second = await h.synthesize(plain.id)
    await h.waitTask(second.body.taskId)
    const others = readFakeTtsRequests(h.root).slice(mark)
    expect(others).toHaveLength(3)
    expect(others.every((request) => !('speed_factor' in request))).toBe(true)
  })

  it('改语速不让已生成的句子过期', async () => {
    const project = await h.createProject({ characterId })
    await h.importSrt(project.id, sampleSrt)
    const reply = await h.synthesize(project.id)
    await h.waitTask(reply.body.taskId)
    await h.send('PATCH', `/api/dubbings/${project.id}`, { speed: 0.8 })
    expect((await h.project(project.id)).readyLineCount).toBe(3)
  })
})
