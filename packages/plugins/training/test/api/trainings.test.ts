// 训练的接口，对着 docs/api.md 第 7 节；以及训练成功后自动登记的模型能直接用于推理、记下基于哪个数据集版本。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isTransferredCopy, readFakeAudio, readFakeCalls } from '@cyrano/plugin-gsv/testing'
import type { Training } from '@cyrano/shared'
import { startHarness, type Harness } from '../../../dataset/test/api/helpers'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})

afterAll(async () => {
  await h.close()
})

async function train(body: Record<string, unknown>): Promise<Training> {
  const reply = await h.send('POST', '/api/gsv/trainings', body)
  if (reply.status !== 202) throw new Error(`发起训练失败：${reply.status} ${JSON.stringify(reply.body)}`)
  return reply.body
}

const quick = { sovitsEpochs: 2, gptEpochs: 2, batchSize: 2 }

describe('发起训练 POST /api/trainings', () => {
  it('202：训练记录带任务编号；步骤依次是特征提取、声学模型训练、语言模型训练、登记模型', async () => {
    const { character, dataset } = await h.ready()
    const reply = await h.send('POST', '/api/gsv/trainings', {
      characterId: character.id,
      baseModel: 'v2Pro',
      modelName: '第一版',
      params: quick,
    })
    expect(reply.status).toBe(202)
    expect(reply.body.sliceIds).toHaveLength(3)
    expect(reply.body).toMatchObject({
      characterId: character.id,
      datasetId: dataset.id,
      datasetVersion: '1.1.0',
      baseModel: 'v2Pro',
      modelName: '第一版',
      params: quick,
      modelId: null,
    })
    const task = await h.task(reply.body.taskId)
    expect(task.type).toBe('training')
    expect(task.target).toEqual({ type: 'training', id: reply.body.id })
    expect(task.belongsTo).toEqual({ type: 'character', id: reply.body.characterId })
    expect(task.steps.map((step) => [step.id, step.name])).toEqual([
      ['extract', '特征提取'],
      ['sovits', '声学模型训练'],
      ['gpt', '语言模型训练'],
      ['register', '登记模型'],
    ])
    expect((await h.waitTask(task.id)).status).toBe('succeeded')
  })

  it('参数可选，不填用默认值', async () => {
    const { character, dataset } = await h.ready()
    h.fake({ epochMs: 1 })
    try {
      const training = await train({ characterId: character.id, baseModel: 'v2ProPlus', modelName: '默认参数' })
      expect(training.params).toEqual({ sovitsEpochs: 8, gptEpochs: 15, batchSize: 4 })
      expect((await h.waitTask(training.taskId)).status).toBe('succeeded')
    } finally {
      h.fake({ epochMs: 20 })
    }
  })

  it('成功后自动登记模型：带模型版本和所基于的底模，来源是训练，记录里有 modelId', async () => {
    for (const baseModel of ['v2Pro', 'v2ProPlus'] as const) {
      const { character, dataset } = await h.ready()
      const training = await train({ characterId: character.id, baseModel, modelName: `模型-${baseModel}`, params: quick })
      expect((await h.waitTask(training.taskId)).status).toBe('succeeded')
      const done = (await h.request(`/api/gsv/trainings/${training.id}`)).body as Training
      expect(done.status).toBe('succeeded')
      expect(done.modelId).toBeGreaterThan(0)
      const models = (await h.request(`/api/gsv/models?characterId=${character.id}`)).body
      expect(models).toEqual([
        expect.objectContaining({
          id: done.modelId,
          name: `模型-${baseModel}`,
          version: baseModel,
          baseModel,
          source: 'trained',
          trainingId: training.id,
        }),
      ])
    }
  })

  it('登记出的模型能直接用于推理', async () => {
    const { character, dataset } = await h.ready()
    const training = await train({ characterId: character.id, baseModel: 'v2ProPlus', modelName: '能合成', params: quick })
    await h.waitTask(training.taskId)
    const { modelId } = (await h.request(`/api/gsv/trainings/${training.id}`)).body
    const [slice] = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    const reference = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: slice.id })
    expect(reference.status).toBe(201)
    const inference = await h.send('POST', '/api/gsv/inferences', {
      characterId: character.id,
      modelId,
      referenceId: reference.body.id,
      text: '用新模型合成',
    })
    expect(inference.status).toBe(202)
    expect((await h.waitTask(inference.body.taskId)).status).toBe('succeeded')
    const audio = await h.request(`/api/gsv/inferences/${inference.body.id}/audio`)
    const used = readFakeAudio(audio.body)
    const model = h.host.ctx.get('gsvModel')!.getModel(modelId)!
    expect(isTransferredCopy(used.gpt, model.gptPath, h.dataDir)).toBe(true)
    expect(isTransferredCopy(used.sovits, model.sovitsPath, h.dataDir)).toBe(true)
  })

  it('训练清单只有一处来源：特征提取的四步读同一份清单，里面是没剔除的切片', async () => {
    const { character, dataset } = await h.reviewing()
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    await h.send('PATCH', `/api/slices/${slices[0].id}`, { excluded: true })
    await h.send('PATCH', `/api/slices/${slices[1].id}`, { text: '校对过的文本' })
    await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    const before = readFakeCalls(h.root).length
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '清单', params: quick })
    await h.waitTask(training.taskId)
    const calls = readFakeCalls(h.root).slice(before)
    const lists = new Set(calls.filter((call) => call.env.inp_text).map((call) => call.env.inp_text))
    expect(lists.size).toBe(1)
    const [list] = [...lists]
    // 清单在计算容器那一侧的临时工作目录里，不在宿主的数据目录里。
    expect(list!.startsWith(join(h.root, 'compute', 'work'))).toBe(true)
    const contents = new Set(calls.filter((call) => call.env.inp_text).map((call) => call.list))
    expect(contents.size).toBe(1)
    const lines = [...contents][0]!.trim().split('\n')
    expect(lines).toHaveLength(slices.length - 1)
    expect(lines.some((line) => line.endsWith('|校对过的文本'))).toBe(true)
  })

  it('400：必填字段缺失或类型不对', async () => {
    const { character, dataset } = await h.ready()
    const good = { characterId: character.id, baseModel: 'v2Pro', modelName: '名字' }
    for (const bad of [
      { ...good, characterId: undefined },
      { ...good, characterId: 'x' },
      { ...good, baseModel: undefined },
      { ...good, modelName: '' },
      { ...good, modelName: 3 },
      { ...good, params: 'x' },
      { ...good, params: { sovitsEpochs: 'x' } },
    ]) {
      expect((await h.send('POST', '/api/gsv/trainings', bad)).status).toBe(400)
    }
  })

  it('422：底模版本不在支持范围；参数超出范围或不认识', async () => {
    const { character, dataset } = await h.ready()
    const good = { characterId: character.id, baseModel: 'v2Pro', modelName: '名字' }
    const version = await h.send('POST', '/api/gsv/trainings', { ...good, baseModel: 'v4' })
    expect(version.status).toBe(422)
    expect(version.body.code).toBe('unsupported_model_version')
    const range = await h.send('POST', '/api/gsv/trainings', { ...good, params: { sovitsEpochs: 0 } })
    expect(range.status).toBe(422)
    expect(range.body.code).toBe('invalid_parameter')
    const fraction = await h.send('POST', '/api/gsv/trainings', { ...good, params: { batchSize: 1.5 } })
    expect(fraction.status).toBe(422)
    expect(fraction.body.code).toBe('invalid_parameter')
    const unknown = await h.send('POST', '/api/gsv/trainings', { ...good, params: { learningRate: 1 } })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('unknown_parameter')
  })

  it('404：角色不存在', async () => {
    const reply = await h.send('POST', '/api/gsv/trainings', { characterId: 9999, baseModel: 'v2Pro', modelName: 'x' })
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('character_not_found')
  })

  it('409 dataset_not_reviewed：还有没剔除又没校对的切片就训练，给出没校对的数量', async () => {
    const { character } = await h.reviewing()
    const reply = await h.send('POST', '/api/gsv/trainings', { characterId: character.id, baseModel: 'v2Pro', modelName: 'x' })
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('dataset_not_reviewed')
    expect(reply.body.details).toEqual({ unreviewed: 3 })
  })

  it('没剔除的切片都校对过就能训练：没校对的已剔除的不拦', async () => {
    const { character, dataset } = await h.reviewing()
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    // 新清洗出几段没校对的，再剔除它们：剔除的不要求校对。
    await h.material(dataset.id, undefined, 'more.wav')
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    const fresh = (await h.request(`/api/datasets/${dataset.id}/slices?reviewed=false&size=100`)).body.items
    expect(fresh).toHaveLength(3)
    await h.send('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: fresh.map((item: { id: number }) => item.id), excluded: true })
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '只用校对过的', params: quick })
    expect(training.sliceIds).toEqual(slices.map((item: { id: number }) => item.id))
    await h.waitTask(training.taskId)
  })

  it('409 dataset_no_slices：没有可以训练的切片（还没清洗）', async () => {
    const character = await h.character()
    const empty = await h.send('POST', '/api/gsv/trainings', { characterId: character.id, baseModel: 'v2Pro', modelName: 'x' })
    expect(empty.status).toBe(409)
    expect(empty.body.code).toBe('dataset_no_slices')
  })

  it('409 resource_in_use：数据集正在清洗时不能训练；之后别的训练排着不碍事', async () => {
    const { character, dataset } = await h.ready()
    await h.material(dataset.id, undefined, 'more.wav')
    h.fake({ stepMs: 400, epochMs: 200 })
    try {
      const started = await h.preprocess(dataset.id)
      const reply = await h.send('POST', '/api/gsv/trainings', { characterId: character.id, baseModel: 'v2Pro', modelName: 'x' })
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      await h.waitTask(started.taskId!)
      // 新切片没校对，确认后可以训练；连着发起两次，第二次排在后面。
      await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
      const one = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '一', params: quick })
      const two = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '二', params: quick })
      await h.waitTask(one.taskId)
      await h.waitTask(two.taskId)
    } finally {
      h.fake({ stepMs: 0, epochMs: 20 })
    }
  })

  it('训练期间：数据集不能改（素材、切片、确认校对）、不能删，角色不能删', async () => {
    const { character, dataset } = await h.ready()
    const [slice] = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    const [material] = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    h.fake({ epochMs: 300 })
    try {
      const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '占用', params: quick })
      for (const [method, path, body] of [
        ['PATCH', `/api/slices/${slice.id}`, { text: '改' }],
        ['POST', `/api/datasets/${dataset.id}/review/complete`, undefined],
        ['DELETE', `/api/materials/${material.id}`, undefined],
        ['DELETE', `/api/datasets/${dataset.id}`, undefined],
        ['DELETE', `/api/characters/${character.id}`, undefined],
      ] as const) {
        const reply = await h.send(method, path, body)
        expect(reply.status, path).toBe(409)
        expect(reply.body.code).toBe('resource_in_use')
      }
      await h.waitTask(training.taskId)
      expect((await h.send('PATCH', `/api/slices/${slice.id}`, { text: '训练完了就能改' })).status).toBe(200)
    } finally {
      h.fake({ epochMs: 20 })
    }
  })

  it('某一步失败后重试：已完成的步骤不重做', async () => {
    const { character, dataset } = await h.ready()
    h.fake({ failScript: 's1_train.py' })
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '重试', params: quick })
    const failed = await h.waitTask(training.taskId)
    expect(failed.status).toBe('failed')
    expect(failed.steps.map((step) => step.status)).toEqual(['done', 'done', 'failed', 'pending'])
    expect((await h.request(`/api/gsv/trainings/${training.id}`)).body).toMatchObject({ status: 'failed', modelId: null })
    h.fake({ failScript: undefined })
    const before = readFakeCalls(h.root).length
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    expect((await h.waitTask(failed.id)).status).toBe('succeeded')
    const scripts = readFakeCalls(h.root).slice(before).map((call) => call.script)
    expect(scripts).not.toContain('1-get-text.py')
    expect(scripts).not.toContain('s2_train.py')
    expect(scripts).toContain('s1_train.py')
    expect((await h.request(`/api/gsv/trainings/${training.id}`)).body.modelId).toBeGreaterThan(0)
  })
})

describe('训练结束后的清理', () => {
  it('成功后清掉续训存档、中间权重和产物记录，保留预处理特征', async () => {
    const { character } = await h.ready()
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '清理', params: quick })
    expect((await h.waitTask(training.taskId)).status).toBe('succeeded')
    const expDir = join(h.root, 'work', 'trainings', String(training.id))

    // 续训存档和中间权重都不在了。
    expect(existsSync(join(expDir, 'logs_s1_v2Pro'))).toBe(false)
    expect(existsSync(join(expDir, 'logs_s2_v2Pro'))).toBe(false)
    expect(existsSync(join(expDir, 'weights'))).toBe(false)
    expect(existsSync(join(expDir, 'outputs.json'))).toBe(false)

    // 重新训练还要用的预处理特征留着。
    for (const feature of ['2-name2text.txt', '6-name2semantic.tsv', '4-cnhubert', '5-wav32k', '7-sv_cn']) {
      expect(existsSync(join(expDir, feature)), feature).toBe(true)
    }
    // 权重已经移交给登记的模型，模型照常可用。
    const done = (await h.request(`/api/gsv/trainings/${training.id}`)).body as Training
    expect(done.modelId).toBeGreaterThan(0)
    const model = h.host.ctx.get('gsvModel')!.getModel(done.modelId!)
    expect(existsSync(model!.gptPath)).toBe(true)
    expect(existsSync(model!.sovitsPath)).toBe(true)
  })

  it('失败时不清理：续训存档和产物记录留着，重试还能接着做', async () => {
    const { character } = await h.ready()
    h.fake({ failScript: 's1_train.py' })
    try {
      const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '不清理', params: quick })
      expect((await h.waitTask(training.taskId)).status).toBe('failed')
      const expDir = join(h.root, 'work', 'trainings', String(training.id))
      // 声学模型的存档是接着训的依据，失败后必须还在。
      expect(existsSync(join(expDir, 'logs_s2_v2Pro'))).toBe(true)
      expect(existsSync(join(expDir, 'outputs.json'))).toBe(true)
      expect(existsSync(join(expDir, '6-name2semantic.tsv'))).toBe(true)
    } finally {
      h.fake({ failScript: undefined })
    }
  })
})

describe('训练记录 GET /api/trainings', () => {
  it('列表可按角色、数据集筛选；单条记录', async () => {
    const a = await h.ready()
    const b = await h.ready()
    const one = await train({ characterId: a.character.id, baseModel: 'v2Pro', modelName: 'a', params: quick })
    const two = await train({ characterId: b.character.id, baseModel: 'v2Pro', modelName: 'b', params: quick })
    await h.waitTask(one.taskId)
    await h.waitTask(two.taskId)
    const byCharacter = (await h.request(`/api/gsv/trainings?characterId=${a.character.id}`)).body
    expect(byCharacter.map((item: Training) => item.id)).toEqual([one.id])
    const byDataset = (await h.request(`/api/gsv/trainings?datasetId=${b.dataset.id}`)).body
    expect(byDataset.map((item: Training) => item.id)).toEqual([two.id])
    const all = (await h.request('/api/gsv/trainings')).body.map((item: Training) => item.id)
    expect(all).toEqual(expect.arrayContaining([one.id, two.id]))
    const single = await h.request(`/api/gsv/trainings/${one.id}`)
    expect(single.status).toBe(200)
    expect(single.body).toMatchObject({ id: one.id, status: 'succeeded' })
  })

  it('400：筛选参数写法不对；404：记录不存在', async () => {
    expect((await h.request('/api/gsv/trainings?characterId=x')).status).toBe(400)
    expect((await h.request('/api/gsv/trainings?datasetId=-1')).status).toBe(400)
    for (const id of ['9999', 'abc']) {
      const reply = await h.request(`/api/gsv/trainings/${id}`)
      expect(reply.status).toBe(404)
      expect(reply.body.code).toBe('training_not_found')
    }
  })
})

describe('删除', () => {
  it('删训练记录：连同训练中间产物；已登记的模型保留', async () => {
    const { character, dataset } = await h.ready()
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '要删的', params: quick })
    await h.waitTask(training.taskId)
    const work = join(h.root, 'work', 'trainings', String(training.id))
    expect(existsSync(work)).toBe(true)
    expect((await h.send('DELETE', `/api/gsv/trainings/${training.id}`)).status).toBe(204)
    expect(existsSync(work)).toBe(false)
    expect((await h.request(`/api/gsv/trainings/${training.id}`)).status).toBe(404)
    const models = (await h.request(`/api/gsv/models?characterId=${character.id}`)).body
    expect(models.map((model: { name: string }) => model.name)).toEqual(['要删的'])
    expect((await h.send('DELETE', `/api/gsv/trainings/${training.id}`)).body.code).toBe('training_not_found')
  })

  it('409：排队中或运行中的训练不能删', async () => {
    const { character, dataset } = await h.ready()
    h.fake({ epochMs: 300 })
    try {
      const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '还在训', params: quick })
      const reply = await h.send('DELETE', `/api/gsv/trainings/${training.id}`)
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      await h.waitTask(training.taskId)
    } finally {
      h.fake({ epochMs: 20 })
    }
  })

  it('删数据集：训练中间产物一起删掉，训练记录和训练出的模型保留', async () => {
    const { character, dataset } = await h.ready()
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '留下', params: quick })
    await h.waitTask(training.taskId)
    const work = join(h.root, 'work', 'trainings', String(training.id))
    expect(existsSync(work)).toBe(true)
    expect((await h.send('DELETE', `/api/datasets/${dataset.id}`)).status).toBe(200)
    expect(existsSync(work)).toBe(false)
    expect((await h.request(`/api/gsv/trainings/${training.id}`)).status).toBe(200)
    expect((await h.request(`/api/gsv/models?characterId=${character.id}`)).body).toHaveLength(1)
  })

  it('删角色：连同它的训练记录和中间产物', async () => {
    const { character, dataset } = await h.ready()
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: 'x', params: quick })
    await h.waitTask(training.taskId)
    expect((await h.send('DELETE', `/api/characters/${character.id}`)).status).toBe(204)
    expect((await h.request(`/api/gsv/trainings/${training.id}`)).status).toBe(404)
    expect(readdirSync(join(h.root, 'work', 'trainings'))).not.toContain(String(training.id))
  })

  it('训练插件关着时删掉的数据集和角色：下次启动时清掉留下的中间产物和记录', async () => {
    const kept = await h.ready()
    const gone = await h.ready()
    const t1 = await train({ characterId: kept.character.id, baseModel: 'v2Pro', modelName: 'k', params: quick })
    const t2 = await train({ characterId: gone.character.id, baseModel: 'v2Pro', modelName: 'g', params: quick })
    await h.waitTask(t1.taskId)
    await h.waitTask(t2.taskId)
    expect((await h.setPlugin('training', false)).status).toBe(200)
    expect((await h.send('DELETE', `/api/datasets/${kept.dataset.id}`)).status).toBe(200)
    expect((await h.send('DELETE', `/api/characters/${gone.character.id}`)).status).toBe(204)
    expect((await h.setPlugin('training', true)).status).toBe(200)
    expect(existsSync(join(h.root, 'work', 'trainings', String(t1.id)))).toBe(false)
    expect((await h.request(`/api/gsv/trainings/${t1.id}`)).status).toBe(200)
    expect((await h.request(`/api/gsv/trainings/${t2.id}`)).status).toBe(404)
    expect(existsSync(join(h.root, 'work', 'trainings', String(t2.id)))).toBe(false)
  })
})

describe('数据集训练之后又改了：模型和训练记录记着训练时的版本', () => {
  it('加新素材、只清洗新的、版本号第二段加 1；旧模型和训练记录仍标着训练时的版本号和切片', async () => {
    const { character, dataset } = await h.ready()
    expect(dataset.version).toBe('1.1.0')
    const oldSlices = (await h.request(`/api/datasets/${dataset.id}/slices?size=100`)).body.items
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '旧版本', params: quick })
    await h.waitTask(training.taskId)
    const trained = (await h.request(`/api/gsv/trainings/${training.id}`)).body as Training
    expect(trained).toMatchObject({ status: 'succeeded', datasetVersion: '1.1.0', datasetId: dataset.id })
    expect(trained.sliceIds).toEqual(oldSlices.map((item: { id: number }) => item.id))
    const listModels = async () => (await h.request(`/api/gsv/models?characterId=${character.id}`)).body

    // 往训练过的数据集里加素材：版本 1.2.0，新素材没清洗。
    await h.material(dataset.id, undefined, 'new.wav')
    expect(await h.dataset(character.id)).toMatchObject({ version: '1.2.0', pendingMaterialCount: 1, unreviewedCount: 0 })
    // 只清洗新素材：旧切片不动，新切片没校对，版本号不变。
    const before = readFakeCalls(h.root).length
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    const separate = readFakeCalls(h.root).slice(before).filter((call) => call.script === 'separate.py')
    expect(separate).toHaveLength(1)
    const all = (await h.request(`/api/datasets/${dataset.id}/slices?size=100`)).body.items
    expect(all.slice(0, 3)).toEqual(oldSlices)
    expect(await h.dataset(character.id)).toMatchObject({ version: '1.2.0', sliceCount: 6, unreviewedCount: 3 })
    // 没校对完就训练：被拦下。
    const blocked = await h.send('POST', '/api/gsv/trainings', { characterId: character.id, baseModel: 'v2Pro', modelName: 'x' })
    expect(blocked.body.code).toBe('dataset_not_reviewed')

    // 旧模型仍标着 1.1.0；训练记录里的版本和切片没有变。
    expect(await listModels()).toEqual([expect.objectContaining({ trainingId: training.id, datasetVersion: '1.1.0' })])
    expect(((await h.request(`/api/gsv/trainings/${training.id}`)).body as Training).sliceIds).toEqual(trained.sliceIds)

    // 校对完、重训：新模型基于 1.2.0，旧模型照旧。
    await h.send('POST', `/api/datasets/${dataset.id}/review/complete`)
    const again = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '新版本', params: quick })
    expect(again).toMatchObject({ datasetVersion: '1.2.0' })
    expect(again.sliceIds).toHaveLength(6)
    await h.waitTask(again.taskId)
    const models = await listModels()
    expect(models.map((model: { name: string; datasetVersion: string }) => [model.name, model.datasetVersion])).toEqual([
      ['旧版本', '1.1.0'],
      ['新版本', '1.2.0'],
    ])
    expect((await h.request(`/api/datasets/${dataset.id}`)).body.version).toBe('1.2.0')
  })

  it('删素材、整体更换、删除数据集：已有的模型和训练记录都不受影响', async () => {
    const { character, dataset } = await h.ready()
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '稳定', params: quick })
    await h.waitTask(training.taskId)
    const snapshot = async () => ({
      training: (await h.request(`/api/gsv/trainings/${training.id}`)).body,
      models: (await h.request(`/api/gsv/models?characterId=${character.id}`)).body,
    })
    const before = await snapshot()
    const [material] = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    expect((await h.send('DELETE', `/api/materials/${material.id}`)).status).toBe(204)
    expect(await snapshot()).toEqual(before)
    expect((await h.upload(`/api/datasets/${dataset.id}/materials`, { file: [Buffer.from('x')] }, 'x.wav', 'PUT')).status).toBe(422)
    const replaced = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: [(await import('../../../dataset/src/testing')).makeTone({ seconds: 4, amplitude: 0.5 })] }, 'r.wav', 'PUT')
    expect(replaced.status).toBe(200)
    expect(await snapshot()).toEqual(before)
    const fresh = await h.send('DELETE', `/api/datasets/${dataset.id}`)
    expect(fresh.body.version).toBe('3.0.0')
    expect(await snapshot()).toEqual(before)
    expect(before.training).toMatchObject({ datasetVersion: '1.1.0' })
  })

  it('重试时数据集已经变了、训练开始时的切片不在了：任务失败 dataset_changed，不会悄悄换一批', async () => {
    const { character, dataset } = await h.ready()
    h.fake({ failScript: '1-get-text.py' })
    const training = await train({ characterId: character.id, baseModel: 'v2Pro', modelName: '会失败', params: quick })
    const failed = await h.waitTask(training.taskId)
    expect(failed.status).toBe('failed')
    h.fake({ failScript: undefined })
    const [material] = (await h.request(`/api/datasets/${dataset.id}/materials`)).body
    expect((await h.send('DELETE', `/api/materials/${material.id}`)).status).toBe(204)
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    const again = await h.waitTask(failed.id)
    expect(again.status).toBe('failed')
    expect(again.error?.code).toBe('dataset_changed')
  })
})
