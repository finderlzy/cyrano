// 数据集、素材和版本号的接口，对着 docs/api.md 第 5.1 节：
// 每个角色始终一份数据集；新增、删除、整体更换素材各自怎么改版本号；正被使用时不能改。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeTone } from '../../src/testing'
import { startHarness, type Harness } from './helpers'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})

afterAll(async () => {
  await h.close()
})

const tone = (seconds = 2) => makeTone({ seconds, amplitude: 0.5 })
const get = async (id: number) => (await h.request(`/api/datasets/${id}`)).body

describe('每个角色始终一份数据集', () => {
  it('建角色时一起建好：1.0.0，没有素材和切片，更新时间等于创建时间', async () => {
    const character = await h.character('甲', 'ja')
    const dataset = await h.dataset(character.id)
    expect(dataset).toEqual({
      id: expect.any(Number),
      characterId: character.id,
      language: 'ja',
      status: 'idle',
      version: '1.0.0',
      updatedAt: expect.any(String),
      taskId: null,
      presliced: false,
      materialCount: 0,
      pendingMaterialCount: 0,
      sliceCount: 0,
      keptSliceCount: 0,
      flaggedSliceCount: 0,
      reRecognizeSliceCount: 0,
      unreviewedCount: 0,
      totalDuration: 0,
      createdAt: expect.any(String),
    })
    expect(dataset.updatedAt).toBe(dataset.createdAt)
  })

  it('按 characterId 查到的是一份数据集（对象），重复查是同一份', async () => {
    const character = await h.character()
    const a = await h.dataset(character.id)
    const b = await h.dataset(character.id)
    expect(Array.isArray(a)).toBe(false)
    expect(b.id).toBe(a.id)
  })

  it('没有新建接口：POST /api/datasets 是 404', async () => {
    const character = await h.character()
    expect((await h.send('POST', '/api/datasets', { characterId: character.id })).status).toBe(404)
  })

  it('400：没给 characterId 或写法不对；404：角色不存在', async () => {
    expect((await h.request('/api/datasets')).status).toBe(400)
    expect((await h.request('/api/datasets?characterId=abc')).status).toBe(400)
    const missing = await h.request('/api/datasets?characterId=9999')
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('character_not_found')
  })

  it('语言跟着角色走：角色改了语言，数据集也变', async () => {
    const character = await h.character('改语言', 'zh')
    const dataset = await h.dataset(character.id)
    expect(dataset.language).toBe('zh')
    await h.send('PATCH', `/api/characters/${character.id}`, { language: 'ja' })
    expect((await get(dataset.id)).language).toBe('ja')
  })

  it('单个：404 数据集不存在，编号写法不对也一样', async () => {
    for (const id of ['9999', 'abc', '0']) {
      const reply = await h.request(`/api/datasets/${id}`)
      expect(reply.status).toBe(404)
      expect(reply.body.code).toBe('dataset_not_found')
    }
  })
})

describe('素材与版本号', () => {
  it('新增素材：201，返回新增的素材数组，版本第二段加 1，更新时间随之变化', async () => {
    const character = await h.character()
    const before = await h.dataset(character.id)
    const data = tone(2.5)
    const reply = await h.upload(`/api/datasets/${before.id}/materials`, { file: data }, '第一集.wav')
    expect(reply.status).toBe(201)
    expect(reply.body).toHaveLength(1)
    expect(reply.body[0]).toMatchObject({ datasetId: before.id, name: '第一集.wav', size: data.length, cleaned: false })
    expect(reply.body[0].duration).toBeCloseTo(2.5, 2)
    const after = await get(before.id)
    expect(after).toMatchObject({ version: '1.1.0', materialCount: 1, pendingMaterialCount: 1 })
    expect(after.updatedAt >= before.updatedAt).toBe(true)
    expect((await h.request(`/api/datasets/${before.id}/materials`)).body).toEqual(reply.body)
  })

  it('一次请求带几份文件只算一次新增：版本号只加一次', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    const reply = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: [tone(1), tone(2), tone(3)] })
    expect(reply.status).toBe(201)
    expect(reply.body).toHaveLength(3)
    expect((await get(dataset.id)).version).toBe('1.1.0')
    await h.material(dataset.id)
    expect((await get(dataset.id)).version).toBe('1.2.0')
  })

  it('上传视频：由清洗环境一侧的工具量出声音的时长', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    const reply = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: Buffer.from('FAKEMEDIA 1440') }, 'ep01.mkv')
    expect(reply.status).toBe(201)
    expect(reply.body[0].duration).toBe(1440)
  })

  it('422：读不出声音；一次上传里有一份读不出，整次都不生效，版本不变', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    const reply = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: Buffer.from('garbage') }, 'x.mp4')
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('invalid_audio')
    const mixed = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: [tone(), Buffer.from('garbage')] }, 'y.mp4')
    expect(mixed.status).toBe(422)
    expect((await h.request(`/api/datasets/${dataset.id}/materials`)).body).toEqual([])
    expect((await get(dataset.id)).version).toBe('1.0.0')
    const dir = join(h.dataDir, 'datasets', String(dataset.id), 'materials')
    expect(existsSync(dir) ? readdirSync(dir) : []).toHaveLength(0)
  })

  it('400：不是表单、没有文件；404：数据集不存在', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    expect((await h.send('POST', `/api/datasets/${dataset.id}/materials`, { file: 'x' })).status).toBe(400)
    expect((await h.upload(`/api/datasets/${dataset.id}/materials`, { note: 'x' })).status).toBe(400)
    const missing = await h.upload('/api/datasets/9999/materials', { file: tone(1) })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('dataset_not_found')
    expect((await h.request('/api/datasets/9999/materials')).body.code).toBe('dataset_not_found')
  })

  it('删除素材：204，文件一起删掉，版本第三段加 1；404：素材不存在', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    const material = await h.material(dataset.id)
    expect((await get(dataset.id)).version).toBe('1.1.0')
    const dir = join(h.dataDir, 'datasets', String(dataset.id), 'materials')
    expect(readdirSync(dir)).toHaveLength(1)
    expect((await h.send('DELETE', `/api/materials/${material.id}`)).status).toBe(204)
    expect(readdirSync(dir)).toHaveLength(0)
    expect(await get(dataset.id)).toMatchObject({ materialCount: 0, version: '1.1.1' })
    const again = await h.send('DELETE', `/api/materials/${material.id}`)
    expect(again.status).toBe(404)
    expect(again.body.code).toBe('material_not_found')
    expect((await get(dataset.id)).version).toBe('1.1.1')
  })

  it('整体更换：清空全部素材和切片，换成新的，第一段加 1，后两段归零', async () => {
    const { dataset } = await h.reviewing()
    expect(await get(dataset.id)).toMatchObject({ version: '1.1.0', sliceCount: 3 })
    const old = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    const reply = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: [tone(3), tone(4)] }, 'new.wav', 'PUT')
    expect(reply.status).toBe(200)
    expect(reply.body).toHaveLength(2)
    expect(reply.body.map((item: { id: number }) => item.id)).not.toContain(old[0].id)
    expect(await get(dataset.id)).toMatchObject({
      version: '2.0.0',
      materialCount: 2,
      pendingMaterialCount: 2,
      sliceCount: 0,
      unreviewedCount: 0,
      taskId: null,
    })
    const dir = join(h.dataDir, 'datasets', String(dataset.id))
    expect(readdirSync(join(dir, 'materials'))).toHaveLength(2)
    expect(existsSync(join(dir, 'slices')) ? readdirSync(join(dir, 'slices')) : []).toHaveLength(0)
    expect((await h.request(`/api/datasets/${dataset.id}/slices`)).body.total).toBe(0)
  })

  it('整体更换要求至少一份文件；有读不出的就整个不动', async () => {
    const { dataset } = await h.reviewing()
    expect((await h.upload(`/api/datasets/${dataset.id}/materials`, { note: 'x' }, 'x.wav', 'PUT')).status).toBe(400)
    const bad = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: Buffer.from('garbage') }, 'x.mp4', 'PUT')
    expect(bad.status).toBe(422)
    expect(await get(dataset.id)).toMatchObject({ version: '1.1.0', sliceCount: 3 })
  })

  it('删除素材时它切出的切片一起删，别的素材的切片不动', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    const first = await h.material(dataset.id)
    const started = await h.preprocess(dataset.id)
    await h.waitTask(started.taskId!)
    const second = await h.material(dataset.id)
    const again = await h.preprocess(dataset.id)
    await h.waitTask(again.taskId!)
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(slices).toHaveLength(6)
    expect(slices.filter((slice: { materialId: number }) => slice.materialId === first.id)).toHaveLength(3)
    expect((await h.send('DELETE', `/api/materials/${first.id}`)).status).toBe(204)
    const left = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(left).toHaveLength(3)
    expect(left.every((slice: { materialId: number }) => slice.materialId === second.id)).toBe(true)
    expect(readdirSync(join(h.dataDir, 'datasets', String(dataset.id), 'slices'))).toHaveLength(3)
  })
})

describe('删除数据集 DELETE /api/datasets/{id}', () => {
  it('200：连同素材、切片和中间产物一起删掉，随即建一份空的，版本第一段加 1', async () => {
    const { character, dataset } = await h.reviewing()
    const data = join(h.dataDir, 'datasets', String(dataset.id))
    const work = join(h.root, 'work', 'datasets', String(dataset.id))
    expect(existsSync(data)).toBe(true)
    expect(existsSync(work)).toBe(true)
    const reply = await h.send('DELETE', `/api/datasets/${dataset.id}`)
    expect(reply.status).toBe(200)
    // 被删的是 1.1.0，新的是 2.0.0，空的。
    expect(reply.body).toMatchObject({
      characterId: character.id,
      version: '2.0.0',
      status: 'idle',
      taskId: null,
      presliced: false,
      materialCount: 0,
      sliceCount: 0,
    })
    expect(reply.body.id).not.toBe(dataset.id)
    expect(existsSync(data)).toBe(false)
    expect(existsSync(work)).toBe(false)
    expect((await h.request(`/api/datasets/${dataset.id}`)).status).toBe(404)
    expect((await h.dataset(character.id)).id).toBe(reply.body.id)
  })

  it('删到第三段不为零的：1.1.1 之后是 2.0.0；再删是 3.0.0', async () => {
    const character = await h.character()
    const dataset = await h.dataset(character.id)
    const material = await h.material(dataset.id)
    await h.send('DELETE', `/api/materials/${material.id}`)
    expect((await get(dataset.id)).version).toBe('1.1.1')
    const first = await h.send('DELETE', `/api/datasets/${dataset.id}`)
    expect(first.body.version).toBe('2.0.0')
    const second = await h.send('DELETE', `/api/datasets/${first.body.id}`)
    expect(second.body.version).toBe('3.0.0')
  })

  it('404：数据集不存在', async () => {
    const reply = await h.send('DELETE', '/api/datasets/9999')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('dataset_not_found')
  })
})

describe('正被清洗或训练使用时不能改', () => {
  it('409 resource_in_use：清洗中不能新增、删除、更换素材，不能删数据集', async () => {
    h.fake({ stepMs: 400 })
    try {
      const character = await h.character()
      const dataset = await h.dataset(character.id)
      const material = await h.material(dataset.id)
      const started = await h.preprocess(dataset.id)
      const version = (await get(dataset.id)).version
      const attempts = [
        await h.upload(`/api/datasets/${dataset.id}/materials`, { file: tone(1) }),
        await h.upload(`/api/datasets/${dataset.id}/materials`, { file: tone(1) }, 'x.wav', 'PUT'),
        await h.send('DELETE', `/api/materials/${material.id}`),
        await h.send('DELETE', `/api/datasets/${dataset.id}`),
        await h.send('PATCH', `/api/datasets/${dataset.id}`, { presliced: true }),
      ]
      for (const reply of attempts) {
        expect(reply.status).toBe(409)
        expect(reply.body.code).toBe('resource_in_use')
        expect(reply.body.details.tasks).toEqual([started.taskId])
      }
      expect((await get(dataset.id)).version).toBe(version)
      await h.waitTask(started.taskId!)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })
})

describe('环境未就绪', () => {
  it('写操作返回 409 environment_not_ready，查询照常；建角色不受影响', async () => {
    const other = await startHarness({ environmentNotReady: true })
    try {
      const character = await other.character()
      const dataset = await other.dataset(character.id)
      const reply = await other.upload(`/api/datasets/${dataset.id}/materials`, { file: tone(1) })
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('environment_not_ready')
      expect((await other.request(`/api/datasets/${dataset.id}`)).status).toBe(200)
    } finally {
      await other.close()
    }
  })
})
