// 导入已清洗好的音频 POST /api/datasets/{id}/imports，对着 docs/api.md 5.2 节：
// 给 TTS 用的只做识别、之后照常校对；给变声用的直接成为已校对、没有文本的切片；版本号按新增素材算。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFakeCalls } from '@cyrano/plugin-gsv/testing'
import type { Dataset, Slice } from '@cyrano/shared'
import { makeTone } from '../../src/testing'
import { startHarness, type Harness } from './helpers'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})

afterAll(async () => {
  await h.close()
})

interface Clip {
  name: string
  data: Buffer
}

const clip = (name: string, seconds = 3): Clip => ({ name, data: makeTone({ seconds, amplitude: 0.5 }) })

function importAudio(datasetId: number, purpose: string | null, clips: Clip[]) {
  const form = new FormData()
  if (purpose !== null) form.append('purpose', purpose)
  for (const item of clips) form.append('file', new Blob([new Uint8Array(item.data)]), item.name)
  return h.request(`/api/datasets/${datasetId}/imports`, { method: 'POST', body: form })
}

async function fresh(language: 'zh' | 'ja' = 'zh') {
  const character = await h.character('导入', language)
  return { character, dataset: await h.dataset(character.id) }
}

const slicesOf = async (datasetId: number): Promise<Slice[]> =>
  (await h.request(`/api/datasets/${datasetId}/slices?size=100`)).body.items

describe('给 TTS 用（purpose=tts）：从识别开始', () => {
  it('202：返回清洗中的数据集；任务只有识别一步；做完每份音频一段切片，文本是识别的，都没校对；版本号第二段加 1', async () => {
    const { dataset } = await fresh()
    const before = readFakeCalls(h.root).length
    const reply = await importAudio(dataset.id, 'tts', [clip('一.wav'), clip('二.wav')])
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({ id: dataset.id, status: 'preprocessing', version: '1.1.0' })
    const task = await h.task(reply.body.taskId)
    expect(task.type).toBe('preprocess')
    expect(task.steps.map((step) => step.id)).toEqual(['asr'])
    expect(task.belongsTo).toEqual({ type: 'character', id: dataset.characterId })
    expect((await h.waitTask(task.id)).status).toBe('succeeded')

    // 只跑了识别，而且两份音频一次做完（识别模型只加载一次）：没有去背景音、去混响，也没有再切片。
    expect(readFakeCalls(h.root).slice(before).map((call) => call.script)).toEqual(['asr.py'])
    const done = await h.dataset(dataset.characterId)
    expect(done).toMatchObject({ sliceCount: 2, keptSliceCount: 2, unreviewedCount: 2, pendingMaterialCount: 0, version: '1.1.0' })
    const slices = await slicesOf(dataset.id)
    // 替身按这一批里的先后编号。
    expect(slices.map((slice) => slice.text)).toEqual(['第1句funasr', '第2句funasr'])
    expect(slices.every((slice) => !slice.reviewed && slice.duration > 2.9)).toBe(true)
    const materials = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    expect(materials.map((item: { name: string; cleaned: boolean }) => [item.name, item.cleaned])).toEqual([
      ['一.wav', true],
      ['二.wav', true],
    ])
  })

  it('导入的音频不参与之后的常规清洗：再发起清洗没有要做的素材', async () => {
    const { dataset } = await fresh()
    const reply = await importAudio(dataset.id, 'tts', [clip('a.wav')])
    await h.waitTask(reply.body.taskId)
    const again = await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, {})
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('dataset_nothing_to_preprocess')
  })

  it('识别出错：错误写明文件；继续（重试）只识别没做完的，已识别的不重做', async () => {
    const { dataset } = await fresh()
    // 先导入一份做完；再导入的一份，素材编号是前一份加 1，让它识别失败。
    const probe = await importAudio(dataset.id, 'tts', [clip('好.wav')])
    await h.waitTask(probe.body.taskId)
    const first = (await h.request(`/api/datasets/${dataset.id}/materials`)).body[0].id
    h.fake({ failFiles: { 'asr.py': [`${first + 1}.wav`] } })
    const reply = await importAudio(dataset.id, 'tts', [clip('坏.wav')])
    const failed = await h.waitTask(reply.body.taskId)
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatchObject({ code: 'preprocess_failed', details: { step: 'asr', file: '坏.wav' } })
    expect(failed.error!.message).toContain('坏.wav')
    expect(await h.dataset(dataset.characterId)).toMatchObject({ status: 'idle', pendingMaterialCount: 0, sliceCount: 1 })
    h.fake({ failFiles: {} })
    const before = readFakeCalls(h.root).length
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    expect((await h.waitTask(failed.id)).status).toBe('succeeded')
    expect(readFakeCalls(h.root).slice(before).map((call) => call.inputs)).toEqual([[`${first + 1}/${first + 1}.wav`]])
    expect(await h.dataset(dataset.characterId)).toMatchObject({ sliceCount: 2, unreviewedCount: 2 })
  })

  it('409 preprocess_step_unavailable：识别的插件没开', async () => {
    const { dataset } = await fresh()
    expect((await h.setPlugin('asr', false)).status).toBe(200)
    try {
      const reply = await importAudio(dataset.id, 'tts', [clip('a.wav')])
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('preprocess_step_unavailable')
      expect((await h.request(`/api/datasets/${dataset.id}/materials`)).body).toEqual([])
    } finally {
      await h.setPlugin('asr', true)
    }
  })
})

describe('给变声用（purpose=conversion）：直接可训练', () => {
  it('201：每份音频直接成为已校对、没有文本的切片，不识别、不跑任何清洗脚本；版本号第二段加 1', async () => {
    const { dataset } = await fresh()
    const before = readFakeCalls(h.root).length
    const reply = await importAudio(dataset.id, 'conversion', [clip('甲.wav', 3), clip('乙.wav', 5)])
    expect(reply.status).toBe(201)
    expect(reply.body).toMatchObject({
      id: dataset.id,
      status: 'idle',
      version: '1.1.0',
      sliceCount: 2,
      keptSliceCount: 2,
      unreviewedCount: 0,
      pendingMaterialCount: 0,
    })
    expect(reply.body.totalDuration).toBeCloseTo(8, 1)
    expect(readFakeCalls(h.root).slice(before)).toEqual([])
    const slices = await slicesOf(dataset.id)
    expect(slices.map((slice) => [slice.text, slice.reviewed, slice.excluded])).toEqual([
      ['', true, false],
      ['', true, false],
    ])
    const materials = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    expect(materials.every((item: { cleaned: boolean }) => item.cleaned)).toBe(true)
    // 切片能试听。
    expect((await h.request(`/api/slices/${slices[0]!.id}/audio`)).status).toBe(200)
  })

  it('变声能直接训练（不要求校对和文本），GSV 不能（没有文本）：422 slice_text_empty 列出切片', async () => {
    const { character, dataset } = await fresh()
    await importAudio(dataset.id, 'conversion', [clip('甲.wav')])
    const gsv = await h.send('POST', '/api/gsv/trainings', { characterId: character.id, baseModel: 'v2Pro', modelName: '试' })
    expect(gsv.status).toBe(422)
    expect(gsv.body.code).toBe('slice_text_empty')
    expect(gsv.body.details.sliceIds).toHaveLength(1)
  })

  it('和清洗出的切片混在一起：确认校对完成只看没校对的切片，导入的没有文本也不挡', async () => {
    const { character, dataset } = await fresh()
    await importAudio(dataset.id, 'conversion', [clip('甲.wav')])
    await h.material(dataset.id)
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    const mixed = await h.dataset(character.id)
    expect(mixed).toMatchObject({ sliceCount: 4, unreviewedCount: 3 })
    const done = await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    expect(done.status).toBe(200)
    expect(done.body.unreviewedCount).toBe(0)
    // 版本号：导入一次加了第二段，上传素材又加了一次。
    expect(done.body.version).toBe('1.2.0')
  })
})

describe('导入的请求不合要求', () => {
  it('400：没带文件；purpose 缺失或不是 tts、conversion', async () => {
    const { dataset } = await fresh()
    expect((await importAudio(dataset.id, 'tts', [])).status).toBe(400)
    expect((await importAudio(dataset.id, null, [clip('a.wav')])).status).toBe(400)
    expect((await importAudio(dataset.id, 'rvc', [clip('a.wav')])).status).toBe(400)
    expect(await h.dataset(dataset.characterId)).toMatchObject({ version: '1.0.0', materialCount: 0 })
  })

  it('422 invalid_audio：有读不出声音的文件，整次导入都不生效', async () => {
    const { dataset } = await fresh()
    for (const purpose of ['tts', 'conversion']) {
      const reply = await importAudio(dataset.id, purpose, [clip('好.wav'), { name: '坏.wav', data: Buffer.from('RIFF\0\0\0\0WAVEjunkjunkjunk') }])
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('invalid_audio')
    }
    expect(await h.dataset(dataset.characterId)).toMatchObject({ version: '1.0.0', materialCount: 0, sliceCount: 0 })
  })

  it('404：数据集不存在', async () => {
    const reply = await importAudio(9999, 'tts', [clip('a.wav')])
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('dataset_not_found')
  })

  it('409 resource_in_use：数据集正在清洗', async () => {
    const { dataset } = await fresh()
    await h.material(dataset.id)
    h.fake({ stepMs: 500 })
    try {
      const started = await h.preprocess(dataset.id)
      const reply = await importAudio(dataset.id, 'conversion', [clip('a.wav')])
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      await h.waitTask(started.taskId!, undefined, 20000)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })
})

describe('GSV 训练的快照', () => {
  it('确认校对后的数据集有文本，可以发起 GSV 训练', async () => {
    const { character } = await h.ready()
    const dataset: Dataset = await h.dataset(character.id)
    expect(dataset.unreviewedCount).toBe(0)
    const reply = await h.send('POST', '/api/gsv/trainings', { characterId: character.id, baseModel: 'v2Pro', modelName: '行' })
    expect(reply.status).toBe(202)
    await h.send('POST', `/api/tasks/${reply.body.taskId}/cancel`)
  })
})
