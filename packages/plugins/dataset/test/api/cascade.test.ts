// 数据集参与角色的连带删除：删角色时连同它的数据集（不再重建）；
// 数据集插件关着时删掉的，下次启动时清掉；关着时建的角色，下次启动时补建；重启后数据都在。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startHarness, type Harness } from './helpers'

let h: Harness

beforeEach(async () => {
  h = await startHarness()
})

afterEach(async () => {
  await h.close()
})

describe('删除角色', () => {
  it('连同它的数据集、素材、切片和清洗的中间产物，且不再重建；别的角色的不动', async () => {
    const mine = await h.reviewing()
    const theirs = await h.reviewing()
    const data = join(h.dataDir, 'datasets', String(mine.dataset.id))
    const work = join(h.root, 'work', 'datasets', String(mine.dataset.id))
    expect(existsSync(data) && existsSync(work)).toBe(true)
    expect((await h.send('DELETE', `/api/characters/${mine.character.id}`)).status).toBe(204)
    expect(existsSync(data)).toBe(false)
    expect(existsSync(work)).toBe(false)
    expect((await h.request(`/api/datasets/${mine.dataset.id}`)).status).toBe(404)
    expect((await h.request(`/api/datasets?characterId=${mine.character.id}`)).status).toBe(404)
    expect((await h.request(`/api/datasets/${theirs.dataset.id}`)).status).toBe(200)
    expect(existsSync(join(h.dataDir, 'datasets', String(theirs.dataset.id)))).toBe(true)
  })

  it('数据集插件关着时删的角色：数据集插件下次启动时清掉它留下的数据', async () => {
    const { character, dataset } = await h.reviewing()
    expect((await h.setPlugin('dataset', false)).status).toBe(200)
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
    expect(existsSync(join(h.dataDir, 'datasets', String(dataset.id)))).toBe(true)
    expect((await h.setPlugin('dataset', true)).status).toBe(200)
    expect(existsSync(join(h.dataDir, 'datasets', String(dataset.id)))).toBe(false)
    expect(existsSync(join(h.root, 'work', 'datasets', String(dataset.id)))).toBe(false)
    expect((await h.request(`/api/datasets/${dataset.id}`)).status).toBe(404)
  })

  it('数据集插件关着时建的角色：插件再启动时补建一份 1.0.0', async () => {
    expect((await h.setPlugin('dataset', false)).status).toBe(200)
    const character = await h.character('补建')
    expect((await h.setPlugin('dataset', true)).status).toBe(200)
    const dataset = await h.dataset(character.id)
    expect(dataset).toMatchObject({ version: '1.0.0', materialCount: 0 })
  })

  it('重启后数据都在：数据集、版本号、切片、校对标记', async () => {
    const { dataset } = await h.ready()
    await h.restart()
    const reply = await h.request(`/api/datasets/${dataset.id}`)
    expect(reply.body).toMatchObject({ version: '1.1.0', sliceCount: 3, unreviewedCount: 0 })
    expect((await h.request(`/api/datasets/${dataset.id}/slices?reviewed=true`)).body.total).toBe(3)
  })
})
