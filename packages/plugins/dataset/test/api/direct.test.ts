// 不清洗，直接用这些素材 POST /api/datasets/{id}/use-materials，对着 docs/api.md 5.2 节：
// 把还没清洗的素材直接变成切片；规则同导入已清洗好的音频；单份超过 30 秒的整个操作拒绝。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFakeCalls } from '@cyrano/plugin-gsv/testing'
import type { Slice } from '@cyrano/shared'
import { makeFloatWav, makePcm24, makeTone } from '../../src/testing'
import { startHarness, type Harness } from './helpers'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})

afterAll(async () => {
  await h.close()
})

const tone = (seconds = 3) => makeTone({ seconds, amplitude: 0.5 })

async function fresh() {
  const character = await h.character('直接用', 'zh')
  return { character, dataset: await h.dataset(character.id) }
}

const direct = (datasetId: number, body: unknown) => h.send('POST', `/api/datasets/${datasetId}/use-materials`, body)
const slicesOf = async (datasetId: number): Promise<Slice[]> => (await h.request(`/api/datasets/${datasetId}/slices?size=100`)).body.items

describe('给变声用（conversion）', () => {
  it('201：待清洗的素材直接成为已校对、没有文本的切片，不跑任何脚本；版本号第二段加 1；已有切片不动', async () => {
    const { character, dataset } = await fresh()
    await h.material(dataset.id, tone(3), '甲.wav')
    await h.material(dataset.id, tone(5), '乙.wav')
    const before = readFakeCalls(h.root).length
    const reply = await direct(dataset.id, { purpose: 'conversion' })
    expect(reply.status).toBe(201)
    // 上传两份素材一次请求一次：1.1.0 再 1.2.0 是两次请求，所以是 1.2.0 之后再加一次。
    expect(reply.body).toMatchObject({ status: 'idle', sliceCount: 2, unreviewedCount: 0, pendingMaterialCount: 0, version: '1.3.0' })
    expect(readFakeCalls(h.root).slice(before)).toEqual([])
    expect((await slicesOf(dataset.id)).map((slice) => [slice.text, slice.reviewed])).toEqual([
      ['', true],
      ['', true],
    ])
    const materials = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    expect(materials.every((item: { cleaned: boolean }) => item.cleaned)).toBe(true)
    expect((await h.dataset(character.id)).sliceCount).toBe(2)
  })

  it('接受 32 位浮点 WAV', async () => {
    const { dataset } = await fresh()
    await h.material(dataset.id, makeFloatWav(3, 0.5), '浮点.wav')
    expect((await direct(dataset.id, { purpose: 'conversion' })).status).toBe(201)
  })

  it('只处理没清洗的素材：已清洗的素材和切片不动', async () => {
    const { character, dataset } = await fresh()
    await h.material(dataset.id)
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect((await h.dataset(character.id)).sliceCount).toBe(3)
    await h.material(dataset.id, tone(4), '新.wav')
    const reply = await direct(dataset.id, { purpose: 'conversion' })
    expect(reply.status).toBe(201)
    expect(reply.body).toMatchObject({ sliceCount: 4, unreviewedCount: 3 })
    expect((await slicesOf(dataset.id)).filter((slice) => slice.reviewed)).toHaveLength(1)
  })
})

describe('给 TTS 用（tts）', () => {
  it('202：只做识别一步，之后切片都没校对、有识别文本；版本号第二段加 1', async () => {
    const { character, dataset } = await fresh()
    await h.material(dataset.id, tone(3), '一.wav')
    await h.material(dataset.id, tone(3), '二.wav')
    const before = readFakeCalls(h.root).length
    const reply = await direct(dataset.id, { purpose: 'tts' })
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({ status: 'preprocessing', version: '1.3.0' })
    const task = await h.task(reply.body.taskId)
    expect(task.steps.map((step) => step.id)).toEqual(['asr'])
    expect(task.belongsTo).toEqual({ type: 'character', id: character.id })
    expect((await h.waitTask(task.id)).status).toBe('succeeded')
    // 两份素材的识别一次做完：识别模型只加载一次。
    expect(readFakeCalls(h.root).slice(before).map((call) => call.script)).toEqual(['asr.py'])
    expect(await h.dataset(character.id)).toMatchObject({ sliceCount: 2, unreviewedCount: 2, pendingMaterialCount: 0 })
    expect((await slicesOf(dataset.id)).every((slice) => slice.text !== '' && !slice.reviewed)).toBe(true)
  })

  it('识别出错：整批一起重来；错误只说这一步出了什么，不把整批算到某一份素材头上', async () => {
    const { dataset } = await fresh()
    const good = await h.material(dataset.id, tone(3), '好.wav')
    const bad = await h.material(dataset.id, tone(3), '坏.wav')
    h.fake({ failFiles: { 'asr.py': [`${bad.id}.wav`] } })
    const failed = await h.waitTask((await direct(dataset.id, { purpose: 'tts' })).body.taskId)
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatchObject({ code: 'preprocess_failed', details: { step: 'asr' } })
    expect(failed.error!.message).toContain('语音识别出错')
    h.fake({ failFiles: {} })
    const before = readFakeCalls(h.root).length
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    expect((await h.waitTask(failed.id)).status).toBe('succeeded')
    expect(readFakeCalls(h.root).slice(before).map((call) => call.inputs)).toEqual([
      [`${good.id}/${good.id}.wav`, `${bad.id}/${bad.id}.wav`],
    ])
  })

  it('409 preprocess_step_unavailable：识别的插件没开，什么都不改', async () => {
    const { character, dataset } = await fresh()
    await h.material(dataset.id)
    expect((await h.setPlugin('asr', false)).status).toBe(200)
    try {
      const reply = await direct(dataset.id, { purpose: 'tts' })
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('preprocess_step_unavailable')
      expect(await h.dataset(character.id)).toMatchObject({ version: '1.1.0', pendingMaterialCount: 1 })
    } finally {
      await h.setPlugin('asr', true)
    }
  })
})

describe('请求不合要求', () => {
  it('400：purpose 缺失或不是 tts、conversion；请求体不是 JSON 对象', async () => {
    const { dataset } = await fresh()
    await h.material(dataset.id)
    expect((await direct(dataset.id, {})).status).toBe(400)
    expect((await direct(dataset.id, { purpose: 'rvc' })).status).toBe(400)
    expect((await direct(dataset.id, [])).status).toBe(400)
  })

  it('404：数据集不存在', async () => {
    const reply = await direct(9999, { purpose: 'tts' })
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('dataset_not_found')
  })

  it('409：没有素材 dataset_no_materials；素材都已清洗 dataset_nothing_to_preprocess', async () => {
    const { dataset } = await fresh()
    expect((await direct(dataset.id, { purpose: 'conversion' })).body.code).toBe('dataset_no_materials')
    await h.material(dataset.id)
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    const reply = await direct(dataset.id, { purpose: 'conversion' })
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('dataset_nothing_to_preprocess')
  })

  it('409 resource_in_use：数据集正在清洗', async () => {
    const { dataset } = await fresh()
    await h.material(dataset.id)
    h.fake({ stepMs: 500 })
    try {
      const started = await h.preprocess(dataset.id)
      await h.material(dataset.id, tone(3), '另一份.wav').catch(() => undefined)
      const reply = await direct(dataset.id, { purpose: 'conversion' })
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      await h.waitTask(started.taskId!, undefined, 20000)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })

  it('422 material_too_long：有超过 30 秒的素材，整个操作拒绝并列出文件；恰好 30 秒可以', async () => {
    const { character, dataset } = await fresh()
    await h.material(dataset.id, tone(3), '短.wav')
    await h.material(dataset.id, tone(31), '长一.wav')
    await h.material(dataset.id, tone(45), '长二.wav')
    for (const purpose of ['tts', 'conversion']) {
      const reply = await direct(dataset.id, { purpose })
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('material_too_long')
      expect(reply.body.details.files).toEqual(['长一.wav', '长二.wav'])
      expect(reply.body.message).toContain('长一.wav')
    }
    expect(await h.dataset(character.id)).toMatchObject({ sliceCount: 0, pendingMaterialCount: 3, version: '1.3.0' })
    const exact = await fresh()
    await h.material(exact.dataset.id, tone(30), '三十秒.wav')
    expect((await direct(exact.dataset.id, { purpose: 'conversion' })).status).toBe(201)
  })

  it('422 invalid_audio：遇到第一份格式不合格的就停并说出是哪个文件，整次都不生效', async () => {
    const { character, dataset } = await fresh()
    await h.material(dataset.id, tone(3), '好.wav')
    await h.material(dataset.id, makePcm24(3), '二十四位.wav')
    await h.material(dataset.id, makePcm24(3), '另一份坏的.wav')
    for (const purpose of ['tts', 'conversion']) {
      const reply = await direct(dataset.id, { purpose })
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('invalid_audio')
      expect(reply.body.details.name).toBe('二十四位.wav')
      expect(reply.body.message).toContain('二十四位.wav')
    }
    expect(await h.dataset(character.id)).toMatchObject({ sliceCount: 0, pendingMaterialCount: 3, version: '1.3.0' })
  })
})
