// 清洗的接口和流水线，对着 docs/api.md 5.2 节：只清洗没清洗过的素材；清洗步骤扩展点用去混响插件证明。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Context } from 'cordis'
import type { PluginDefinition } from '@cyrano/host'
import { readFakeCalls } from '@cyrano/plugin-gsv/testing'
import type { PreprocessStep } from '@cyrano/shared'
import { makeTone } from '../../src/testing'
import { startHarness, type Harness } from './helpers'

// 测试用的清洗步骤插件：声明在去混响和切片之间，可跳过，把音频原样搬到下一步。
const extraStep: PluginDefinition = {
  manifest: {
    name: 'step-probe',
    title: '测试步骤',
    version: '0.0.0',
    description: '测试用',
    layer: 'small',
    dependencies: ['dataset'],
    apiPrefixes: [],
    hasClient: false,
    defaultEnabled: false,
  },
  plugin: {
    name: 'step-probe',
    inject: ['dataset'],
    apply(ctx: Context) {
      ctx.dataset.registerStep({
        id: 'probe',
        title: '探针',
        description: '原样搬过去',
        order: 25,
        skippable: true,
        async run({ input, output, log }) {
          const { cpSync } = await import('node:fs')
          cpSync(input, output, { recursive: true })
          log('probe step ran')
        },
      })
    },
  },
}

let h: Harness

beforeAll(async () => {
  h = await startHarness({ extra: [extraStep] })
})

afterAll(async () => {
  await h.close()
})

async function steps(): Promise<PreprocessStep[]> {
  const reply = await h.request('/api/preprocess/steps')
  expect(reply.status).toBe(200)
  return reply.body
}

async function freshDataset(language: 'zh' | 'ja' = 'zh') {
  const character = await h.character('清洗', language)
  const dataset = await h.dataset(character.id)
  await h.material(dataset.id)
  return { character, dataset: await h.dataset(character.id) }
}

describe('清洗步骤 GET /api/preprocess/steps', () => {
  it('按流水线顺序列出四个步骤，去背景音、去混响和切片可跳过，识别不可跳过', async () => {
    const list = await steps()
    expect(list.map((step) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
    expect(list.map((step) => step.skippable)).toEqual([true, true, true, false])
    expect(list.map((step) => step.plugin)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
    for (const step of list) expect(step.title).toBeTruthy()
  })

  it('新的步骤插件按它声明的顺序插进流水线，关掉就消失', async () => {
    expect((await h.setPlugin('step-probe', true)).status).toBe(200)
    expect((await steps()).map((step) => step.id)).toEqual(['separate', 'dereverb', 'probe', 'slice', 'asr'])
    expect((await h.setPlugin('step-probe', false)).status).toBe(200)
    expect((await steps()).map((step) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
  })
})

describe('发起清洗 POST /api/datasets/{id}/preprocess', () => {
  it('202：返回清洗中的数据集，带任务编号；任务的步骤就是流水线；做完得到没校对的切片，素材标为已清洗，版本号不变', async () => {
    const { dataset } = await freshDataset()
    const reply = await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, {})
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({ id: dataset.id, status: 'preprocessing' })
    const task = await h.task(reply.body.taskId)
    expect(task.type).toBe('preprocess')
    expect(task.target).toEqual({ type: 'dataset', id: dataset.id })
    expect(task.belongsTo).toEqual({ type: 'character', id: dataset.characterId })
    expect(task.steps.map((step) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
    expect((await h.waitTask(task.id)).status).toBe('succeeded')
    const done = (await h.request(`/api/datasets/${dataset.id}`)).body
    expect(done).toMatchObject({
      status: 'idle',
      sliceCount: 3,
      keptSliceCount: 3,
      unreviewedCount: 3,
      pendingMaterialCount: 0,
      version: '1.1.0',
      taskId: task.id,
    })
    expect((await h.request(`/api/datasets/${dataset.id}/materials`)).body.map((item: { cleaned: boolean }) => item.cleaned)).toEqual([true])
    expect(done.totalDuration).toBeCloseTo(12, 1)
  })

  it('请求体可以不带', async () => {
    const { dataset } = await freshDataset()
    const reply = await h.request(`/api/datasets/${dataset.id}/preprocess`, { method: 'POST' })
    expect(reply.status).toBe(202)
    await h.waitTask(reply.body.taskId)
  })

  it('跳过去混响：任务里没有这一步，去混响的脚本也没跑', async () => {
    const { dataset } = await freshDataset()
    const before = readFakeCalls(h.root).length
    const started = await h.preprocess(dataset.id, { skip: ['dereverb'] })
    const task = await h.waitTask(started.taskId!)
    expect(task.status).toBe('succeeded')
    expect(task.steps.map((step) => step.id)).toEqual(['separate', 'slice', 'asr'])
    const scripts = readFakeCalls(h.root).slice(before).map((call) => call.script)
    expect(scripts).toContain('separate.py')
    expect(scripts).not.toContain('dereverb.py')
  })

  it('整批：每一步的脚本只起一次，几份素材一起交去', async () => {
    const character = await h.character('整批清洗')
    const dataset = await h.dataset(character.id)
    const a = await h.material(dataset.id, makeTone({ seconds: 8, amplitude: 0.5 }), 'a.wav')
    const b = await h.material(dataset.id, makeTone({ seconds: 8, amplitude: 0.5 }), 'b.wav')
    const before = readFakeCalls(h.root).length
    const started = await h.preprocess(dataset.id)
    expect((await h.waitTask(started.taskId!)).status).toBe('succeeded')
    const calls = readFakeCalls(h.root).slice(before)
    const both = [`${a.id}/${a.id}.wav`, `${b.id}/${b.id}.wav`]
    for (const script of ['separate.py', 'dereverb.py', 'slice.py']) {
      const ran = calls.filter((call) => call.script === script)
      expect(ran).toHaveLength(1)
      expect(ran[0]!.inputs).toEqual(both)
    }
    const log = (await h.request(`/api/tasks/${started.taskId}/log`)).body.lines.join('\n')
    expect(log).toContain('去混响：2 份素材，共 2 个文件，一次做完')
    expect(log).toContain('去混响：b.wav（第 2/2 份）')
    // 切片按素材认领：a 切 2 段、b 切 2 段。
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(slices.map((slice: { materialId: number }) => slice.materialId)).toEqual([a.id, a.id, b.id, b.id])
  })

  it('跳过去背景音和去混响：只切片和识别，两个脚本都没跑', async () => {
    const { dataset } = await freshDataset()
    const before = readFakeCalls(h.root).length
    const started = await h.preprocess(dataset.id, { skip: ['separate', 'dereverb'] })
    const task = await h.waitTask(started.taskId!)
    expect(task.status).toBe('succeeded')
    expect(task.steps.map((step) => step.id)).toEqual(['slice', 'asr'])
    expect(readFakeCalls(h.root).slice(before).map((call) => call.script)).toEqual(['slice.py', 'asr.py'])
    expect(await h.dataset(dataset.characterId)).toMatchObject({ sliceCount: 3 })
  })

  it('关掉去混响插件：步骤列表和流水线里都没有这一步；开回来又有了', async () => {
    expect((await h.setPlugin('dereverb', false)).status).toBe(200)
    try {
      expect((await steps()).map((step) => step.id)).toEqual(['separate', 'slice', 'asr'])
      const { dataset } = await freshDataset()
      const before = readFakeCalls(h.root).length
      const started = await h.preprocess(dataset.id)
      const task = await h.waitTask(started.taskId!)
      expect(task.status).toBe('succeeded')
      expect(task.steps.map((step) => step.id)).toEqual(['separate', 'slice', 'asr'])
      expect(readFakeCalls(h.root).slice(before).map((call) => call.script)).not.toContain('dereverb.py')
      // 插件关着时，跳过它就是跳过一个不认识的步骤。
      const other = await freshDataset()
      const rejected = await h.send('POST', `/api/datasets/${other.dataset.id}/preprocess`, { skip: ['dereverb'] })
      expect(rejected.status).toBe(422)
      expect(rejected.body.code).toBe('unknown_preprocess_step')
    } finally {
      expect((await h.setPlugin('dereverb', true)).status).toBe(200)
    }
    expect((await steps()).map((step) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
  })

  it('识别模型按数据集的语言选：中文用 FunASR，日语用 Faster Whisper', async () => {
    for (const [language, engine] of [['zh', 'funasr'], ['ja', 'whisper']] as const) {
      const { dataset } = await freshDataset(language)
      const before = readFakeCalls(h.root).length
      await h.waitTask((await h.preprocess(dataset.id)).taskId!)
      const asr = readFakeCalls(h.root).slice(before).find((call) => call.script === 'asr.py')!
      expect(asr.args).toEqual(expect.arrayContaining(['--language', language, '--engine', engine]))
      const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
      expect(slices[0].text).toContain(engine)
    }
  })

  it('400：skip 不是字符串数组', async () => {
    const { dataset } = await freshDataset()
    expect((await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, { skip: 'dereverb' })).status).toBe(400)
    expect((await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, { skip: [1] })).status).toBe(400)
  })

  it('422：跳过不认识的步骤、跳过不可跳过的步骤', async () => {
    const { dataset } = await freshDataset()
    const unknown = await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, { skip: ['nope'] })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('unknown_preprocess_step')
    const required = await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, { skip: ['asr'] })
    expect(required.status).toBe(422)
    expect(required.body.code).toBe('preprocess_step_required')
    expect((await h.request(`/api/datasets/${dataset.id}`)).body.pendingMaterialCount).toBe(1)
  })

  it('跳过切片：只做去背景音、去混响和识别，切片脚本不跑', async () => {
    const { dataset } = await freshDataset()
    const before = readFakeCalls(h.root).length
    const started = await h.preprocess(dataset.id, { skip: ['slice'] })
    const task = await h.waitTask(started.taskId!)
    expect(task.status).toBe('succeeded')
    expect(task.steps.map((step) => step.id)).toEqual(['separate', 'dereverb', 'asr'])
    const scripts = readFakeCalls(h.root).slice(before).map((call) => call.script)
    expect(scripts).not.toContain('slice.py')
    expect(scripts).toContain('asr.py')
    expect(await h.dataset(dataset.characterId)).toMatchObject({ pendingMaterialCount: 0 })
  })

  it('404：数据集不存在', async () => {
    const reply = await h.send('POST', '/api/datasets/9999/preprocess', {})
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('dataset_not_found')
  })

  it('409：没有素材；素材都已经清洗过', async () => {
    const character = await h.character()
    const empty = await h.dataset(character.id)
    const none = await h.send('POST', `/api/datasets/${empty.id}/preprocess`, {})
    expect(none.status).toBe(409)
    expect(none.body.code).toBe('dataset_no_materials')
    const { dataset } = await h.reviewing()
    const again = await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, {})
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('dataset_nothing_to_preprocess')
  })

  it('409 resource_in_use：已经在清洗了，不能再发起', async () => {
    const { dataset } = await freshDataset()
    h.fake({ stepMs: 300 })
    try {
      const started = await h.preprocess(dataset.id)
      const again = await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, {})
      expect(again.status).toBe(409)
      expect(again.body.code).toBe('resource_in_use')
      await h.waitTask(started.taskId!)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })

  it('某一步失败：任务失败，素材仍是没清洗的；修好后重试，从失败的那步接着做', async () => {
    const { dataset } = await freshDataset()
    h.fake({ failScript: 'slice.py' })
    const started = await h.preprocess(dataset.id)
    const failed = await h.waitTask(started.taskId!)
    expect(failed.status).toBe('failed')
    expect(failed.steps.map((step) => step.status)).toEqual(['done', 'done', 'failed', 'pending'])
    // 清洗步骤在清洗环境里跑，不在 GSV 里：脚本失败算这一步没有产出。
    expect(failed.error?.code).toBe('preprocess_failed')
    expect(await h.request(`/api/datasets/${dataset.id}`)).toMatchObject({
      body: { status: 'idle', sliceCount: 0, pendingMaterialCount: 1 },
    })

    h.fake({ failScript: undefined })
    const before = readFakeCalls(h.root).length
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    const done = await h.waitTask(failed.id)
    expect(done.status).toBe('succeeded')
    expect(readFakeCalls(h.root).slice(before).map((call) => call.script)).toEqual(['slice.py', 'asr.py'])
    expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({ sliceCount: 3, pendingMaterialCount: 0 })
  })

  it('取消：数据集回到空闲，素材仍是没清洗的，可以重新发起', async () => {
    const { dataset } = await freshDataset()
    h.fake({ stepMs: 2000 })
    try {
      const started = await h.preprocess(dataset.id)
      await h.waitTask(started.taskId!, (task) => task.status === 'running')
      expect((await h.request(`/api/datasets/${dataset.id}`)).body.status).toBe('preprocessing')
      expect((await h.send('POST', `/api/tasks/${started.taskId}/cancel`)).status).toBe(200)
      await h.waitTask(started.taskId!)
      expect((await h.request(`/api/datasets/${dataset.id}`)).body).toMatchObject({ status: 'idle', pendingMaterialCount: 1 })
    } finally {
      h.fake({ stepMs: 0 })
    }
    const again = await h.preprocess(dataset.id)
    const result = await h.waitTask(again.taskId!)
    expect(result.status, JSON.stringify(result.error)).toBe('succeeded')
  })

  it('清洗期间角色被任务占着，不能删', async () => {
    const { character, dataset } = await freshDataset()
    h.fake({ stepMs: 400 })
    try {
      const started = await h.preprocess(dataset.id)
      const reply = await h.send('DELETE', `/api/characters/${character.id}`)
      expect(reply.status).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
      await h.waitTask(started.taskId!)
    } finally {
      h.fake({ stepMs: 0 })
    }
  })

  it('再清洗只处理没清洗过的素材：已有切片原样不动，新切片接在后面、都没校对', async () => {
    const { dataset } = await h.ready()
    const first = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(first).toHaveLength(3)
    const old = await h.request(`/api/datasets/${dataset.id}/materials`)
    const added = await h.material(dataset.id, makeTone({ seconds: 8, amplitude: 0.5 }), 'more.wav')
    expect(await h.dataset(dataset.characterId)).toMatchObject({ version: '1.2.0', pendingMaterialCount: 1 })

    const before = readFakeCalls(h.root).length
    const started = await h.preprocess(dataset.id)
    expect((await h.waitTask(started.taskId!)).status).toBe('succeeded')
    // 清洗脚本只拿到新素材这一份。
    const inputs = readFakeCalls(h.root).slice(before).filter((call) => call.script === 'separate.py')
    expect(inputs).toHaveLength(1)

    const all = (await h.request(`/api/datasets/${dataset.id}/slices?size=100`)).body.items
    expect(all).toHaveLength(5)
    // 旧的三段：编号、文本、已校对标记都没变。
    expect(all.slice(0, 3)).toEqual(first)
    // 新的两段：出自新素材，接在后面，没校对。
    const fresh = all.slice(3)
    expect(fresh.every((slice: { materialId: number; reviewed: boolean }) => slice.materialId === added.id && !slice.reviewed)).toBe(true)
    expect(fresh.map((slice: { index: number }) => slice.index)).toEqual([4, 5])
    expect(await h.dataset(dataset.characterId)).toMatchObject({
      version: '1.2.0',
      sliceCount: 5,
      unreviewedCount: 2,
      pendingMaterialCount: 0,
    })
    expect(old.body).toHaveLength(1)
  })

  it('再清洗期间删掉的素材：它的切片不收，其余素材照常收下', async () => {
    const character = await h.character('清洗中删素材')
    const dataset = await h.dataset(character.id)
    const keep = await h.material(dataset.id)
    const started = await h.preprocess(dataset.id)
    await h.waitTask(started.taskId!)
    const gone = await h.material(dataset.id, makeTone({ seconds: 8, amplitude: 0.5 }))
    expect((await h.send('DELETE', `/api/materials/${gone.id}`)).status).toBe(204)
    expect((await h.send('POST', `/api/datasets/${dataset.id}/preprocess`, {})).body.code).toBe('dataset_nothing_to_preprocess')
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(slices.every((slice: { materialId: number }) => slice.materialId === keep.id)).toBe(true)
  })
})

describe('用户声明已切好：presliced 与 PATCH /api/datasets/{id}', () => {
  const patch = (id: number, body: unknown) => h.send('PATCH', `/api/datasets/${id}`, body)

  it('读写 presliced：true / false 都能存，不改版本号；设回 false 就是撤回', async () => {
    const { dataset } = await freshDataset()
    const set = await patch(dataset.id, { presliced: true })
    expect(set.status).toBe(200)
    expect(set.body).toMatchObject({ id: dataset.id, presliced: true, version: dataset.version })
    expect((await h.dataset(dataset.characterId)).presliced).toBe(true)
    const undone = await patch(dataset.id, { presliced: false })
    expect(undone.status).toBe(200)
    expect(undone.body.presliced).toBe(false)
    expect((await h.dataset(dataset.characterId)).presliced).toBe(false)
  })

  it('400：presliced 缺失或不是布尔值；404：数据集不存在', async () => {
    const { dataset } = await freshDataset()
    expect((await patch(dataset.id, {})).status).toBe(400)
    expect((await patch(dataset.id, { presliced: 'yes' })).status).toBe(400)
    const missing = await patch(9999, { presliced: true })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('dataset_not_found')
  })

  it('presliced 为真时发起清洗自动去掉切片：任务里没有 slice，切片脚本不跑；撤回后又恢复切片', async () => {
    const { dataset } = await freshDataset()
    await patch(dataset.id, { presliced: true })
    const before = readFakeCalls(h.root).length
    const started = await h.preprocess(dataset.id)
    const task = await h.waitTask(started.taskId!)
    expect(task.status).toBe('succeeded')
    expect(task.steps.map((step) => step.id)).toEqual(['separate', 'dereverb', 'asr'])
    expect(readFakeCalls(h.root).slice(before).map((call) => call.script)).not.toContain('slice.py')
    // 再传一份新素材并撤回声明：之后的清洗照常做切片。
    await h.material(dataset.id, makeTone({ seconds: 8, amplitude: 0.5 }), 'next.wav')
    await patch(dataset.id, { presliced: false })
    const again = await h.preprocess(dataset.id)
    const second = await h.waitTask(again.taskId!)
    expect(second.status).toBe('succeeded')
    expect(second.steps.map((step) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
  })

  it('整体更换素材和删除数据集都会把 presliced 清零', async () => {
    const { character, dataset } = await freshDataset()
    await patch(dataset.id, { presliced: true })
    expect((await h.dataset(character.id)).presliced).toBe(true)
    const replaced = await h.upload(`/api/datasets/${dataset.id}/materials`, { file: makeTone({ seconds: 8, amplitude: 0.5 }) }, 'new.wav', 'PUT')
    expect(replaced.status).toBe(200)
    expect((await h.dataset(character.id)).presliced).toBe(false)

    await patch(dataset.id, { presliced: true })
    const removed = await h.send('DELETE', `/api/datasets/${dataset.id}`)
    expect(removed.status).toBe(200)
    expect(removed.body.presliced).toBe(false)
    expect((await h.dataset(character.id)).presliced).toBe(false)
  })
})
