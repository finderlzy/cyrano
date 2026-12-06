// RVC 模型、训练、推理的接口测试：经 HTTP 走完整的宿主，计算容器里的 RVC 脚本是替身。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'
import { makeTone } from '../../../dataset/src/testing'
import type { RvcInference, RvcModel, RvcTraining } from '@cyrano/shared'
import { startHarness, type Harness } from '../../../dataset/test/api/helpers'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
  installFakeRvc(h.root)
})

afterAll(async () => {
  await h.close()
})

describe('RVC 模型、训练与推理接口', () => {
  it('导入兼容权重和可选索引，并拒绝不兼容权重', async () => {
    const character = await h.character()
    const form = new FormData()
    form.append('characterId', String(character.id))
    form.append('name', '外部模型')
    form.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
    form.append('index', new Blob(['index']), 'voice.index')
    const reply = await h.request('/api/rvc/models/import', { method: 'POST', body: form })
    expect(reply.status, JSON.stringify(reply.body)).toBe(201)
    expect(reply.body).toMatchObject({
      characterId: character.id,
      name: '外部模型',
      source: 'imported',
      sampleRate: 40000,
      version: 2,
      hasIndex: true,
      params: null,
      pitchMedian: null,
    })
    const model = reply.body as RvcModel
    expect((await h.request(`/api/rvc/models?characterId=${character.id}`)).body).toHaveLength(1)
    expect((await h.request(`/api/rvc/models/${model.id}`)).body.id).toBe(model.id)

    const incompatible = new FormData()
    incompatible.append('characterId', String(character.id))
    incompatible.append('name', '不兼容模型')
    incompatible.append('file', new Blob(['RVC-32K-v2']), 'bad.pth')
    const rejected = await h.request('/api/rvc/models/import', { method: 'POST', body: incompatible })
    expect(rejected.status).toBe(422)
    expect(rejected.body.code).toBe('rvc_model_unsupported')

    // 读不出来的文件（不是 RVC 权重）也按不兼容处理，不当成脚本故障。
    const garbage = new FormData()
    garbage.append('characterId', String(character.id))
    garbage.append('name', '坏文件')
    garbage.append('file', new Blob(['not a checkpoint']), 'broken.pth')
    const broken = await h.request('/api/rvc/models/import', { method: 'POST', body: garbage })
    expect(broken.status).toBe(422)
    expect(broken.body.code).toBe('rvc_model_unsupported')
    expect((await h.request(`/api/rvc/models?characterId=${character.id}`)).body).toHaveLength(1)
  })

  it('使用未校对切片训练并把参数和数据集版本登记到模型', async () => {
    const { character, dataset } = await h.reviewing()
    const reply = await h.send('POST', '/api/rvc/trainings', {
      characterId: character.id,
      modelName: '试训模型',
      params: { epochs: 2, batchSize: 1, pitchMethod: 'harvest' },
    })
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({
      characterId: character.id,
      datasetId: dataset.id,
      datasetVersion: dataset.version,
      sliceIds: expect.any(Array),
      modelName: '试训模型',
      params: { epochs: 2, batchSize: 1, pitchMethod: 'harvest' },
    })
    const task = await h.task(reply.body.taskId)
    expect(task.type).toBe('rvc-training')
    expect(task.target).toEqual({ type: 'rvc-training', id: reply.body.id })
    expect(task.belongsTo).toEqual({ type: 'character', id: reply.body.characterId })
    const finished = await h.waitTask(task.id)
    expect(finished.status, JSON.stringify(finished)).toBe('succeeded')

    const training = (await h.request(`/api/rvc/trainings/${reply.body.id}`)).body as RvcTraining
    expect(training).toMatchObject({ status: 'succeeded', modelId: expect.any(Number) })
    const models = (await h.request(`/api/rvc/models?characterId=${character.id}`)).body as RvcModel[]
    expect(models[0]).toMatchObject({
      id: training.modelId,
      source: 'trained',
      trainingId: training.id,
      datasetVersion: dataset.version,
      params: { epochs: 2, batchSize: 1, pitchMethod: 'harvest' },
      epochs: 2,
      pitchMethod: 'harvest',
      // 训练完建了检索索引，一并登记。
      hasIndex: true,
    })
    // 训练数据是 220 Hz 左右的音，模型记下它的音高中位数；导入的模型没有。
    expect(models[0]!.pitchMedian).toBeGreaterThan(210)
    expect(models[0]!.pitchMedian).toBeLessThan(230)
  })

  it('用默认 RMVPE 变声，输出保持输入时长，并可读取和删除记录', async () => {
    const { character } = await h.character().then(async (owner) => {
      const imported = new FormData()
      imported.append('characterId', String(owner.id))
      imported.append('name', '推理模型')
      imported.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
      const reply = await h.request('/api/rvc/models/import', { method: 'POST', body: imported })
      expect(reply.status, JSON.stringify(reply.body)).toBe(201)
      return { character: owner, model: reply.body as RvcModel }
    })
    const model = (await h.request(`/api/rvc/models?characterId=${character.id}`)).body[0] as RvcModel
    const audio = makeTone({ seconds: 2, amplitude: 0.25 })
    const started = await h.upload('/api/rvc/inferences', {
      characterId: String(character.id),
      modelId: String(model.id),
      file: audio,
    })
    expect(started.status).toBe(202)
    expect(started.body.pitchMethod).toBe('rmvpe')
    const task = await h.task(started.body.taskId)
    expect(task.type).toBe('rvc-inference')
    expect(task.belongsTo).toEqual({ type: 'character', id: character.id })
    const finished = await h.waitTask(task.id)
    expect(finished.status, JSON.stringify(finished)).toBe('succeeded')
    const record = (await h.request(`/api/rvc/inferences/${started.body.id}`)).body as RvcInference
    expect(record).toMatchObject({ status: 'succeeded', pitchMethod: 'rmvpe' })
    const output = await h.request(`/api/rvc/inferences/${record.id}/audio`)
    expect(output.type).toContain('audio/wav')
    expect(Buffer.from(output.body).subarray(0, 4).toString()).toBe('RIFF')
    expect(record.duration).toBeCloseTo(2, 1)
    expect((await h.request(`/api/rvc/inferences?characterId=${character.id}&size=1`)).body.total).toBe(1)
    expect((await h.send('DELETE', `/api/rvc/inferences/${record.id}`)).status).toBe(204)
  })

  it('对无效分页、陌生音高算法和角色越权返回业务错误', async () => {
    const character = await h.character()
    expect((await h.request(`/api/rvc/inferences?page=0&characterId=${character.id}`)).status).toBe(400)
    const imported = new FormData()
    imported.append('characterId', String(character.id))
    imported.append('name', '模型')
    imported.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
    const model = (await h.request('/api/rvc/models/import', { method: 'POST', body: imported })).body as RvcModel
    const invalid = await h.upload('/api/rvc/inferences', {
      characterId: String(character.id),
      modelId: String(model.id),
      pitchMethod: 'unknown',
      file: makeTone({ seconds: 1, amplitude: 0.25 }),
    })
    expect(invalid.status, JSON.stringify(invalid.body)).toBe(422)
    expect(invalid.body.code).toBe('invalid_parameter')
    expect((await h.send('DELETE', '/api/rvc/models/999999')).status).toBe(404)
  })

  it('变调：手填的照用，不填按建议值，记录里留下实际值、建议值和两个中位数', async () => {
    const { character } = await h.reviewing()
    const trained = await h.send('POST', '/api/rvc/trainings', {
      characterId: character.id,
      modelName: '变调模型',
      params: { epochs: 1, batchSize: 1, pitchMethod: 'rmvpe' },
    })
    expect((await h.waitTask(trained.body.taskId)).status).toBe('succeeded')
    const [model] = (await h.request(`/api/rvc/models?characterId=${character.id}`)).body as RvcModel[]
    expect(model!.pitchMedian).toBeGreaterThan(210)

    const convert = async (frequency: number, shift?: string) => {
      const started = await h.upload('/api/rvc/inferences', {
        characterId: String(character.id),
        modelId: String(model!.id),
        ...(shift === undefined ? {} : { pitchShift: shift }),
        file: makeTone({ seconds: 1, amplitude: 0.4, frequency }),
      })
      expect(started.status, JSON.stringify(started.body)).toBe(202)
      const finished = await h.waitTask(started.body.taskId)
      expect(finished.status, JSON.stringify(finished)).toBe('succeeded')
      const record = (await h.request(`/api/rvc/inferences/${started.body.id}`)).body as RvcInference
      const log = (await h.request(`/api/tasks/${started.body.taskId}/log`)).body
      return { started: started.body as RvcInference, record, log: JSON.stringify(log) }
    }

    // 不填：输入 110 Hz、模型约 220 Hz，建议升一个八度；发起时还不知道实际值。
    const auto = await convert(110)
    expect(auto.started).toMatchObject({ pitchShiftAuto: true, pitchShift: null, suggestedPitchShift: null })
    expect(auto.started.modelPitchMedian).toBe(model!.pitchMedian)
    expect(auto.record).toMatchObject({ pitchShiftAuto: true, pitchShift: 12, suggestedPitchShift: 12 })
    expect(auto.record.inputPitchMedian).toBeGreaterThan(105)
    expect(auto.record.inputPitchMedian).toBeLessThan(115)
    expect(auto.log).toContain('pitch_shift 12')

    // 手填：按填的变调，建议值照样记着供对照。
    const manual = await convert(110, '-5')
    expect(manual.started).toMatchObject({ pitchShiftAuto: false, pitchShift: -5 })
    expect(manual.record).toMatchObject({ pitchShiftAuto: false, pitchShift: -5, suggestedPitchShift: 12 })
    expect(manual.log).toContain('pitch_shift -5')

    // 填 0 就是不变调，不会被当成没填。
    const zero = await convert(110, '0')
    expect(zero.record).toMatchObject({ pitchShiftAuto: false, pitchShift: 0, suggestedPitchShift: 12 })

    // 传空等于没填。
    expect((await convert(110, '')).record).toMatchObject({ pitchShiftAuto: true, pitchShift: 12 })

    // 建议值超出范围时截断到 24。
    expect((await convert(10)).record).toMatchObject({ pitchShift: 24, suggestedPitchShift: 24 })
  })

  it('导入的模型没有音高中位数，自动变调按 0，也没有建议值', async () => {
    const character = await h.character()
    const imported = new FormData()
    imported.append('characterId', String(character.id))
    imported.append('name', '无记录模型')
    imported.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
    const model = (await h.request('/api/rvc/models/import', { method: 'POST', body: imported })).body as RvcModel
    const started = await h.upload('/api/rvc/inferences', {
      characterId: String(character.id),
      modelId: String(model.id),
      file: makeTone({ seconds: 1, amplitude: 0.4, frequency: 110 }),
    })
    expect((await h.waitTask(started.body.taskId)).status).toBe('succeeded')
    const record = (await h.request(`/api/rvc/inferences/${started.body.id}`)).body as RvcInference
    expect(record).toMatchObject({
      pitchShiftAuto: true,
      pitchShift: 0,
      suggestedPitchShift: null,
      modelPitchMedian: null,
    })
    expect(record.inputPitchMedian).toBeGreaterThan(105)
  })

  it('变调不是 -24 到 24 的整数时返回 422，且不留下记录', async () => {
    const character = await h.character()
    const imported = new FormData()
    imported.append('characterId', String(character.id))
    imported.append('name', '模型')
    imported.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
    const model = (await h.request('/api/rvc/models/import', { method: 'POST', body: imported })).body as RvcModel
    for (const pitchShift of ['1.5', '25', '-25', 'abc']) {
      const reply = await h.upload('/api/rvc/inferences', {
        characterId: String(character.id),
        modelId: String(model.id),
        pitchShift,
        file: makeTone({ seconds: 1, amplitude: 0.25 }),
      })
      expect(reply.status, pitchShift).toBe(422)
      expect(reply.body.code).toBe('invalid_parameter')
    }
    expect((await h.request(`/api/rvc/inferences?characterId=${character.id}`)).body.total).toBe(0)
  })
})

// docs/api.md 9.1：改名和默认模型。
describe('PATCH /api/rvc/models/{id}', () => {
  const importModel = async (characterId: number, name: string) => {
    const form = new FormData()
    form.append('characterId', String(characterId))
    form.append('name', name)
    form.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
    const reply = await h.request('/api/rvc/models/import', { method: 'POST', body: form })
    expect(reply.status).toBe(201)
    return reply.body as RvcModel
  }

  it('一个角色的第一个模型自动成为默认，之后导入的不是；别的角色各算各的', async () => {
    const character = await h.character()
    const first = await importModel(character.id, '一')
    const second = await importModel(character.id, '二')
    expect([first.isDefault, second.isDefault]).toEqual([true, false])
    const other = await h.character()
    expect((await importModel(other.id, '别人的')).isDefault).toBe(true)
  })

  it('改名：200，只改名字；名字为空 400；不存在 404 rvc_model_not_found', async () => {
    const character = await h.character()
    const model = await importModel(character.id, '旧名')
    const reply = await h.send('PATCH', `/api/rvc/models/${model.id}`, { name: '新名', source: 'trained' })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ ...model, name: '新名' })
    expect((await h.send('PATCH', `/api/rvc/models/${model.id}`, { name: ' ' })).status).toBe(400)
    expect((await h.send('PATCH', `/api/rvc/models/${model.id}`, {})).status).toBe(400)
    const missing = await h.send('PATCH', '/api/rvc/models/99999', { name: 'x' })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('rvc_model_not_found')
  })

  it('设为默认：同角色原来的默认取消，别的角色不受影响；取消默认后没有默认；不是布尔值 400', async () => {
    const character = await h.character()
    const first = await importModel(character.id, '一')
    const second = await importModel(character.id, '二')
    const other = await h.character()
    const otherModel = await importModel(other.id, '别人的')

    const set = await h.send('PATCH', `/api/rvc/models/${second.id}`, { isDefault: true })
    expect(set.status).toBe(200)
    expect(set.body.isDefault).toBe(true)
    const list = (await h.request(`/api/rvc/models?characterId=${character.id}`)).body as RvcModel[]
    // 列表按新到旧排。
    expect(list.map((item) => [item.id, item.isDefault])).toEqual([[second.id, true], [first.id, false]])
    expect((await h.request(`/api/rvc/models/${otherModel.id}`)).body.isDefault).toBe(true)

    expect((await h.send('PATCH', `/api/rvc/models/${second.id}`, { isDefault: false })).body.isDefault).toBe(false)
    const after = (await h.request(`/api/rvc/models?characterId=${character.id}`)).body as RvcModel[]
    expect(after.some((item) => item.isDefault)).toBe(false)
    expect((await h.send('PATCH', `/api/rvc/models/${second.id}`, { isDefault: 'yes' })).status).toBe(400)
  })
})
