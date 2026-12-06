// 被任务使用的资源不能删：角色管理留下的 409，由任务队列接上（docs/api.md 1.1 节）。
// 任务排队中或运行中时，删除它用到的角色、参考音频、模型返回 409 resource_in_use；任务结束后能删。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFakeModel } from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'
import { startHarness, step, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let reference: { id: number }
let model: { id: number }

function form(fields: Record<string, string | Buffer>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') data.append(key, value)
    else data.append(key, new Blob([new Uint8Array(value)]), `${key}.bin`)
  }
  return data
}

beforeEach(async () => {
  h = await startHarness()
  character = (await h.send('POST', '/api/characters', { name: '小明', language: 'zh' })).body
  reference = (
    await h.request('/api/gsv/references', {
      method: 'POST',
      body: form({ characterId: String(character.id), file: makeWav(5), text: '你好' }),
    })
  ).body
  const files = writeFakeModel(join(h.root, 'fixtures'), 'm', { version: 'v2Pro' })
  model = (
    await h.request('/api/gsv/models', {
      method: 'POST',
      body: form({ characterId: String(character.id), name: '模型', gpt: readFileSync(files.gptPath), sovits: readFileSync(files.sovitsPath) }),
    })
  ).body
  expect(reference.id).toBeGreaterThan(0)
  expect(model.id).toBeGreaterThan(0)
})
afterEach(async () => {
  await h.close()
})

const uses = () => [
  { type: 'character', id: character.id },
  { type: 'reference', id: reference.id },
  { type: 'model', id: model.id },
]

describe('删除正在被任务使用的资源', () => {
  it('运行中：删角色、参考音频、模型都是 409 resource_in_use，什么都没删', async () => {
    const task = await h.enqueue([step('a', 30)], { uses: uses() })
    await h.waitTask(task.id, (current) => current.status === 'running')
    for (const path of [`/api/gsv/references/${reference.id}`, `/api/gsv/models/${model.id}`, `/api/characters/${character.id}`]) {
      const reply = await h.send('DELETE', path)
      expect(reply.status, path).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      expect(reply.body.details.tasks).toEqual([task.id])
    }
    expect((await h.request(`/api/characters/${character.id}`)).status).toBe(200)
    expect((await h.request(`/api/gsv/references?characterId=${character.id}`)).body).toHaveLength(1)
    expect((await h.request(`/api/gsv/models?characterId=${character.id}`)).body).toHaveLength(1)
    await h.send('POST', `/api/tasks/${task.id}/cancel`)
  })

  it('排队中也算占用；取消后就能删', async () => {
    const blocker = await h.enqueue([step('a', 30)])
    const task = await h.enqueue([step('a', 0.1)], { uses: [{ type: 'model', id: model.id }] })
    await h.waitTask(blocker.id, (current) => current.status === 'running')
    expect((await h.send('DELETE', `/api/gsv/models/${model.id}`)).status).toBe(409)
    // 没被用到的照常能删。
    expect((await h.send('DELETE', `/api/gsv/references/${reference.id}`)).status).toBe(204)

    await h.send('POST', `/api/tasks/${task.id}/cancel`)
    expect((await h.send('DELETE', `/api/gsv/models/${model.id}`)).status).toBe(204)
    await h.send('POST', `/api/tasks/${blocker.id}/cancel`)
  })

  it('任务结束后释放：能删角色', async () => {
    const task = await h.enqueue([step('a', 0.1)], { uses: uses() })
    await h.waitTask(task.id, (current) => current.status === 'succeeded')
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
  })

  it('任务队列关掉后不再参与检查', async () => {
    await h.enqueue([step('a', 30)], { uses: uses() })
    await h.send('PATCH', '/api/plugins/task', { enabled: false })
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
  })
})
