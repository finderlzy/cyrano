// 校对的接口，对着 docs/api.md 5.3 节：按切片记校对；以及 6.2 节里“从已校对的切片登记参考音频”。
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { concatWav, makeTone } from '../../src/testing'
import { startHarness, type Harness } from './helpers'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})

afterAll(async () => {
  await h.close()
})

const slicesOf = async (datasetId: number, query = '') =>
  (await h.request(`/api/datasets/${datasetId}/slices${query}`)).body

describe('切片列表 GET /api/datasets/{id}/slices', () => {
  it('分页：items、page、size、total；按先后排列，带时长、文本、剔除标记和质检提示', async () => {
    const { dataset } = await h.reviewing()
    const reply = await h.request(`/api/datasets/${dataset.id}/slices?page=1&size=2`)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ page: 1, size: 2, total: 3 })
    expect(reply.body.items).toHaveLength(2)
    const [first] = reply.body.items
    expect(first).toMatchObject({ datasetId: dataset.id, index: 1, excluded: false, reviewed: false, hints: [] })
    expect(first.materialId).toBeGreaterThan(0)
    expect(first.duration).toBeCloseTo(4, 2)
    expect(first.text).toBeTruthy()
    const second = (await h.request(`/api/datasets/${dataset.id}/slices?page=2&size=2`)).body
    expect(second.items.map((item: { index: number }) => item.index)).toEqual([3])
  })

  it('400：分页参数不对、筛选值不对', async () => {
    const { dataset } = await h.reviewing()
    expect((await h.request(`/api/datasets/${dataset.id}/slices?page=0`)).status).toBe(400)
    expect((await h.request(`/api/datasets/${dataset.id}/slices?size=101`)).status).toBe(400)
    expect((await h.request(`/api/datasets/${dataset.id}/slices?excluded=maybe`)).status).toBe(400)
    expect((await h.request(`/api/datasets/${dataset.id}/slices?flagged=1`)).status).toBe(400)
    expect((await h.request(`/api/datasets/${dataset.id}/slices?reviewed=maybe`)).status).toBe(400)
  })

  it('404：数据集不存在', async () => {
    const reply = await h.request('/api/datasets/9999/slices')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('dataset_not_found')
  })

  it('质检不只看时长：过短、过长、太小声、爆音、文本为空、字数和时长对不上都会提示；能按有无提示筛选', async () => {
    // 素材依次是：正常 4 秒、过短 1 秒、过长 13 秒、太小声 4 秒、爆音 4 秒、正常 4 秒。
    const material = concatWav([
      makeTone({ seconds: 4, amplitude: 0.5 }),
      makeTone({ seconds: 1, amplitude: 0.5 }),
      makeTone({ seconds: 13, amplitude: 0.5 }),
      makeTone({ seconds: 4, amplitude: 0.01 }),
      makeTone({ seconds: 4, amplitude: 3 }),
      makeTone({ seconds: 4, amplitude: 0.5 }),
      makeTone({ seconds: 4, amplitude: 0.5 }),
    ])
    h.fake({
      sliceSeconds: [4, 1, 13, 4, 4, 4, 4],
      asrTexts: ['正常的一句话', 'はい', '这是一段很长很长的话，说了很久很久，一直没有停下来', '小声说话', '大声说话', '', '字'],
    })
    try {
      const { dataset } = await h.reviewing({ material })
      const { items } = await slicesOf(dataset.id, '?size=100')
      // 有提示又没剔除的排最前，其余按原来的先后。
      expect(items.map((item: { index: number; hints: string[] }) => [item.index, item.hints])).toEqual([
        [2, ['too_short']],
        [3, ['too_long']],
        [4, ['too_quiet']],
        [5, ['clipping']],
        [6, ['text_empty']],
        [7, ['speech_rate']],
        [1, []],
      ])
      const flagged = await slicesOf(dataset.id, '?flagged=true&size=100')
      expect(flagged.total).toBe(6)
      const clean = await slicesOf(dataset.id, '?flagged=false')
      expect(clean.items.map((item: { index: number }) => item.index)).toEqual([1])
      // 先排序再分页：前两页都是有提示的，正常的那段落到最后一页。
      expect((await slicesOf(dataset.id, '?page=1&size=2')).items.map((item: { index: number }) => item.index)).toEqual([2, 3])
      expect((await slicesOf(dataset.id, '?page=4&size=2')).items.map((item: { index: number }) => item.index)).toEqual([1])
    } finally {
      h.fake({ sliceSeconds: 4, asrTexts: undefined })
    }
  })
})

describe('修改切片 PATCH /api/slices/{id}', () => {
  it('改识别文本：质检提示随之重算', async () => {
    h.fake({ asrTexts: ['', '第二句', '第三句'] })
    try {
      const { dataset } = await h.reviewing()
      const [first] = (await slicesOf(dataset.id)).items
      expect(first.hints).toEqual(['text_empty'])
      const reply = await h.send('PATCH', `/api/slices/${first.id}`, { text: '改好的一句话' })
      expect(reply.status).toBe(200)
      expect(reply.body).toMatchObject({ id: first.id, text: '改好的一句话', hints: [] })
    } finally {
      h.fake({ asrTexts: undefined })
    }
  })

  it('剔除与恢复：只打标记，不删文件；数据集的切片计数随之变化', async () => {
    const { dataset } = await h.reviewing()
    const [first] = (await slicesOf(dataset.id)).items
    const excluded = await h.send('PATCH', `/api/slices/${first.id}`, { excluded: true })
    expect(excluded.status).toBe(200)
    expect(excluded.body.excluded).toBe(true)
    expect((await h.request(`/api/slices/${first.id}/audio`)).status).toBe(200)
    const after = (await h.request(`/api/datasets/${dataset.id}`)).body
    expect(after).toMatchObject({ sliceCount: 3, keptSliceCount: 2 })
    expect(after.totalDuration).toBeCloseTo(8, 1)
    expect((await slicesOf(dataset.id, '?excluded=true')).items.map((item: { id: number }) => item.id)).toEqual([first.id])
    expect((await slicesOf(dataset.id, '?excluded=false')).total).toBe(2)
    const restored = await h.send('PATCH', `/api/slices/${first.id}`, { excluded: false })
    expect(restored.body.excluded).toBe(false)
  })

  it('400：字段类型不对或什么都没改', async () => {
    const { dataset } = await h.reviewing()
    const [first] = (await slicesOf(dataset.id)).items
    expect((await h.send('PATCH', `/api/slices/${first.id}`, { text: 1 })).status).toBe(400)
    expect((await h.send('PATCH', `/api/slices/${first.id}`, { excluded: 'yes' })).status).toBe(400)
    expect((await h.send('PATCH', `/api/slices/${first.id}`, {})).status).toBe(400)
  })

  it('404：切片不存在', async () => {
    const reply = await h.send('PATCH', '/api/slices/99999', { excluded: true })
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('slice_not_found')
  })

  it('已校对的切片照样能改文本、剔除，改了之后仍是已校对，版本号不变', async () => {
    const { dataset } = await h.ready()
    const [first] = (await slicesOf(dataset.id)).items
    const edited = await h.send('PATCH', `/api/slices/${first.id}`, { text: '再改', excluded: true })
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ text: '再改', excluded: true, reviewed: true })
    expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({ version: '1.1.0', unreviewedCount: 0 })
  })

  it('409 resource_in_use：数据集正在清洗时不能改', async () => {
    const { dataset } = await h.ready()
    const [first] = (await slicesOf(dataset.id)).items
    await h.material(dataset.id)
    h.fake({ stepMs: 400 })
    try {
      const started = await h.preprocess(dataset.id)
      const reply = await h.send('PATCH', `/api/slices/${first.id}`, { text: '再改' })
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      expect(reply.body.details.tasks).toEqual([started.taskId])
      await h.waitTask(started.taskId!)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })
})

describe('批量剔除与恢复 PATCH /api/datasets/{id}/slices', () => {
  it('200：返回改过的切片', async () => {
    const { dataset } = await h.reviewing()
    const ids = (await slicesOf(dataset.id)).items.map((item: { id: number }) => item.id)
    const reply = await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: ids.slice(0, 2), excluded: true })
    expect(reply.status).toBe(200)
    expect(reply.body.map((item: { id: number; excluded: boolean }) => [item.id, item.excluded])).toEqual([
      [ids[0], true],
      [ids[1], true],
    ])
    expect((await h.request(`/api/datasets/${dataset.id}`)).body.keptSliceCount).toBe(1)
    await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids, excluded: false })
    expect((await h.request(`/api/datasets/${dataset.id}`)).body.keptSliceCount).toBe(3)
  })

  it('400：ids 不是正整数数组、excluded 不是布尔值', async () => {
    const { dataset } = await h.reviewing()
    expect((await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: 'x', excluded: true })).status).toBe(400)
    expect((await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: [], excluded: true })).status).toBe(400)
    expect((await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: [1] })).status).toBe(400)
  })

  it('404：数据集不存在；有切片不属于这个数据集时一个都不改', async () => {
    expect((await h.send('PATCH', '/api/datasets/9999/slices', { ids: [1], excluded: true })).body.code).toBe('dataset_not_found')
    const a = await h.reviewing()
    const b = await h.reviewing()
    const mine = (await slicesOf(a.dataset.id)).items[0].id
    const theirs = (await slicesOf(b.dataset.id)).items[0].id
    const reply = await h.send('PATCH', `/api/datasets/${a.dataset.id}/slices`, { ids: [mine, theirs], excluded: true })
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('slice_not_found')
    expect((await slicesOf(a.dataset.id)).items[0].excluded).toBe(false)
  })

  it('409 resource_in_use：数据集正在清洗时不能批量改', async () => {
    const { dataset } = await h.ready()
    const ids = (await slicesOf(dataset.id)).items.map((item: { id: number }) => item.id)
    await h.material(dataset.id)
    h.fake({ stepMs: 400 })
    try {
      const started = await h.preprocess(dataset.id)
      const reply = await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids, excluded: true })
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      await h.waitTask(started.taskId!)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })
})

describe('批量处理质检提示 POST /api/datasets/{id}/slices', () => {
  it('一键剔除：只剔除有提示又没剔除的切片，返回剔除了几段，可以再恢复', async () => {
    const material = concatWav([
      makeTone({ seconds: 4, amplitude: 0.5 }),
      makeTone({ seconds: 1, amplitude: 0.5 }),
      makeTone({ seconds: 4, amplitude: 0.5 }),
    ])
    h.fake({ sliceSeconds: [4, 1, 4], asrTexts: ['正常的一句话', '短', ''] })
    try {
      const { dataset } = await h.reviewing({ material })
      const reply = await h.send('POST', `/api/datasets/${dataset.id}/slices/exclude-flagged`)
      expect(reply.status).toBe(200)
      expect(reply.body).toEqual({ excluded: 2 })
      const after = await slicesOf(dataset.id, '?size=100')
      // 剔除的还在，只是标了剔除；正常的切片没动。
      expect(after.items.map((item: { index: number; excluded: boolean }) => [item.index, item.excluded])).toEqual([
        [1, false],
        [2, true],
        [3, true],
      ])
      expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({
        flaggedSliceCount: 0,
        reRecognizeSliceCount: 0,
        keptSliceCount: 1,
      })
      expect((await h.send('POST', `/api/datasets/${dataset.id}/slices/exclude-flagged`)).body).toEqual({ excluded: 0 })
    } finally {
      h.fake({ sliceSeconds: 4, asrTexts: undefined })
    }
  })

  it('重新识别：只送文本为空、字数和时长对不上的切片，更新文本；剔除的不送', async () => {
    h.fake({ asrTexts: ['', '正常的一句话', '字'] })
    try {
      const { dataset } = await h.reviewing()
      const before = (await slicesOf(dataset.id, '?size=100')).items as Array<{ id: number; index: number; hints: string[] }>
      const targets = before.filter((item) => item.hints.includes('text_empty') || item.hints.includes('speech_rate'))
      expect(targets.map((item) => item.index)).toEqual([1, 3])
      // 文件按切片编号排序：第 1 段拿第一个新文本，第 3 段拿第二个。
      h.fake({ asrTexts: ['补上的第一句', '补上的第三句'] })
      const reply = await h.send('POST', `/api/datasets/${dataset.id}/slices/re-recognize`)
      expect(reply.status).toBe(202)
      expect(reply.body).toMatchObject({ count: 2, taskId: expect.any(Number) })
      const task = await h.waitTask(reply.body.taskId)
      expect(task).toMatchObject({ type: 're-recognize', status: 'succeeded', target: { type: 'dataset', id: dataset.id } })
      const after = (await slicesOf(dataset.id, '?size=100')).items as Array<{ id: number; index: number; text: string }>
      const textOf = new Map(after.map((item) => [item.index, item.text]))
      expect(textOf.get(1)).toBe('补上的第一句')
      expect(textOf.get(3)).toBe('补上的第三句')
      expect(textOf.get(2)).toBe('正常的一句话')
      expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({
        flaggedSliceCount: 0,
        reRecognizeSliceCount: 0,
      })
    } finally {
      h.fake({ asrTexts: undefined })
    }
  })

  it('没有可重新识别的切片：409 dataset_nothing_to_recognize', async () => {
    const { dataset } = await h.reviewing()
    const reply = await h.send('POST', `/api/datasets/${dataset.id}/slices/re-recognize`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('dataset_nothing_to_recognize')
  })
})

describe('试听 GET /api/slices/{id}/audio', () => {
  it('返回 WAV', async () => {
    const { dataset } = await h.reviewing()
    const [first] = (await slicesOf(dataset.id)).items
    const reply = await h.request(`/api/slices/${first.id}/audio`)
    expect(reply.status).toBe(200)
    expect(reply.type).toContain('audio/wav')
    expect((reply.body as Buffer).subarray(0, 4).toString()).toBe('RIFF')
  })

  it('404：切片不存在；文件不在了', async () => {
    expect((await h.request('/api/slices/99999/audio')).body.code).toBe('slice_not_found')
    const { dataset } = await h.reviewing()
    const [first] = (await slicesOf(dataset.id)).items
    rmSync(join(h.dataDir, 'datasets', String(dataset.id), 'slices', `${first.id}.wav`))
    const reply = await h.request(`/api/slices/${first.id}/audio`)
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('slice_file_missing')
  })
})

describe('确认校对完成 POST /api/datasets/{id}/review/complete', () => {
  it('把没校对的切片都标成已校对（含已剔除的），返回数据集；版本号不变', async () => {
    const { dataset } = await h.reviewing()
    const items = (await slicesOf(dataset.id)).items
    expect(items.every((item: { reviewed: boolean }) => !item.reviewed)).toBe(true)
    await h.send('PATCH', `/api/slices/${items[0].id}`, { excluded: true })
    expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({ unreviewedCount: 2, version: '1.1.0' })
    const done = await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ id: dataset.id, unreviewedCount: 0, keptSliceCount: 2, version: '1.1.0' })
    const after = (await slicesOf(dataset.id)).items
    expect(after.every((item: { reviewed: boolean }) => item.reviewed)).toBe(true)
    expect((await slicesOf(dataset.id, '?reviewed=false')).total).toBe(0)
    expect((await slicesOf(dataset.id, '?reviewed=true')).total).toBe(3)
  })

  it('没有“退回”：reopen 接口已经没有；重复确认没有坏处', async () => {
    const { dataset } = await h.reviewing()
    expect((await h.send('POST', `/api/datasets/${dataset.id}/review/reopen`)).status).toBe(404)
    expect((await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)).status).toBe(200)
    expect((await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)).status).toBe(200)
  })

  it('新清洗出的切片没校对，旧的仍是已校对；再确认一次才都算校对过', async () => {
    const { dataset } = await h.ready()
    await h.material(dataset.id)
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({ sliceCount: 6, unreviewedCount: 3 })
    expect((await slicesOf(dataset.id, '?reviewed=true')).total).toBe(3)
    const done = await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    expect(done.body.unreviewedCount).toBe(0)
  })

  it('409 dataset_no_slices：还没有切片', async () => {
    const character = await h.character()
    const created = await h.dataset(character.id)
    const complete = await h.send('POST', `/api/datasets/${created.id}/review/complete`)
    expect(complete.status).toBe(409)
    expect(complete.body.code).toBe('dataset_no_slices')
  })

  it('409：全部剔除了，没有能训练的切片', async () => {
    const { dataset } = await h.reviewing()
    const ids = (await slicesOf(dataset.id)).items.map((item: { id: number }) => item.id)
    await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids, excluded: true })
    const reply = await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('dataset_no_slices')
  })

  it('422：留下的切片里有文本为空的，列出它们；剔除后就能完成', async () => {
    h.fake({ asrTexts: ['第一句', '', '第三句'] })
    try {
      const { dataset } = await h.reviewing()
      const items = (await slicesOf(dataset.id)).items
      const reply = await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('slice_text_empty')
      expect(reply.body.details.sliceIds).toEqual([items[1].id])
      await h.send('PATCH', `/api/slices/${items[1].id}`, { excluded: true })
      expect((await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)).status).toBe(200)
    } finally {
      h.fake({ asrTexts: undefined })
    }
  })

  it('404：数据集不存在', async () => {
    expect((await h.send('POST', '/api/datasets/9999/review/complete')).body.code).toBe('dataset_not_found')
  })
})

describe('从已校对的切片登记参考音频 POST /api/gsv/references', () => {
  const register = (characterId: number, sliceId: number) =>
    h.send('POST', '/api/gsv/references', { characterId, sliceId })

  it('201：复制一份音频，文本和语言取自切片；之后与数据集互不影响', async () => {
    const { character, dataset } = await h.ready()
    const [first] = (await slicesOf(dataset.id)).items
    const reply = await register(character.id, first.id)
    expect(reply.status).toBe(201)
    expect(reply.body).toMatchObject({ source: 'slice', sliceId: first.id, text: first.text, language: 'zh' })
    expect(reply.body.duration).toBeCloseTo(4, 2)
    expect((await h.send('DELETE', `/api/datasets/${dataset.id}`)).status).toBe(200)
    expect((await h.request(`/api/gsv/references/${reply.body.id}/audio`)).status).toBe(200)
  })

  it('409 slice_not_reviewed：这段切片还没校对（别的切片已校对也一样）', async () => {
    const { character, dataset } = await h.reviewing()
    const [first] = (await slicesOf(dataset.id)).items
    const reply = await register(character.id, first.id)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('slice_not_reviewed')
  })

  it('422：切片已剔除；切片属于别的角色', async () => {
    const { character, dataset } = await h.reviewing()
    const [first] = (await slicesOf(dataset.id)).items
    await h.send('PATCH', `/api/slices/${first.id}`, { excluded: true })
    await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    const excluded = await register(character.id, first.id)
    expect(excluded.status).toBe(422)
    expect(excluded.body.code).toBe('slice_excluded')
    const other = await h.character('别人')
    const [second] = (await slicesOf(dataset.id, '?excluded=false')).items
    const foreign = await register(other.id, second.id)
    expect(foreign.status).toBe(422)
    expect(foreign.body.code).toBe('not_owned_by_character')
  })

  it('404：切片不存在', async () => {
    const character = await h.character()
    const reply = await register(character.id, 99999)
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('slice_not_found')
  })

  it('数据集插件关掉后：409 plugin_disabled；角色插件照常', async () => {
    const { character, dataset } = await h.ready()
    const [first] = (await slicesOf(dataset.id)).items
    expect((await h.setPlugin('dataset', false)).status).toBe(200)
    try {
      const reply = await register(character.id, first.id)
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('plugin_disabled')
      expect((await h.request(`/api/characters/${character.id}`)).status).toBe(200)
      expect((await h.request(`/api/datasets/${dataset.id}`)).body.code).toBe('plugin_disabled')
    } finally {
      for (const name of ['dataset', 'separate', 'dereverb', 'slice', 'asr', 'training']) await h.setPlugin(name, true)
    }
    expect(existsSync(join(h.dataDir, 'datasets', String(dataset.id)))).toBe(true)
  })
})
