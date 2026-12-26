// 清洗出错后继续或跳过，对着 docs/api.md 5.2 节“出错与继续”：
// 每一步把所有素材一次交给脚本，脚本做完一份交回一份；出错后继续只做没做完的；出错信息写明哪一步、哪份素材、什么原因；
// 跳过只对可跳过的步骤，去掉那一步后接着做。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Context } from 'cordis'
import type { PluginDefinition } from '@cyrano/host'
import { readFakeCalls } from '@cyrano/plugin-gsv/testing'
import { makeTone } from '../../src/testing'
import { startHarness, type Harness } from './helpers'

// 测试用的清洗步骤插件：排在识别之后、可跳过，把音频原样搬过去，可以让它失败。用来造“最后一步可跳过”的任务。
let tailFails = false
const tailProbe: PluginDefinition = {
  manifest: {
    name: 'tail-probe',
    title: '末尾测试步骤',
    version: '0.0.0',
    description: '测试用',
    layer: 'small',
    dependencies: ['dataset'],
    apiPrefixes: [],
    hasClient: false,
    defaultEnabled: false,
  },
  plugin: {
    name: 'tail-probe',
    inject: ['dataset'],
    apply(ctx: Context) {
      ctx.dataset.registerStep({
        id: 'tail',
        title: '末尾',
        description: '原样搬过去',
        order: 50,
        skippable: true,
        async run({ input, output }) {
          if (tailFails) throw new Error('tail failed')
          const { cpSync } = await import('node:fs')
          cpSync(input, output, { recursive: true })
        },
      })
    },
  },
}

let h: Harness

beforeAll(async () => {
  h = await startHarness({ extra: [tailProbe] })
})

afterAll(async () => {
  await h.close()
})

/** 一个角色、两份素材：a 切成 3 段，b 切成 2 段。 */
async function twoMaterials() {
  const character = await h.character('出错继续')
  const dataset = await h.dataset(character.id)
  const a = await h.material(dataset.id, makeTone({ seconds: 12, amplitude: 0.5 }), 'a.wav')
  const b = await h.material(dataset.id, makeTone({ seconds: 8, amplitude: 0.5 }), 'b.wav')
  return { dataset: await h.dataset(character.id), a, b }
}

const calls = (from: number) => readFakeCalls(h.root).slice(from)
const clean = (from: number) => calls(from).map((call) => [call.script, call.inputs] as const)

describe('某份素材在某一步出错', () => {
  it('任务失败：错误写明哪一步、哪份素材、什么原因；已完成的素材和步骤留在这次任务里', async () => {
    const { dataset, a, b } = await twoMaterials()
    h.fake({ failFiles: { 'dereverb.py': [`${b.id}.wav`] } })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')
    expect(failed.steps.map((step) => step.status)).toEqual(['done', 'failed', 'pending', 'pending'])
    expect(failed.error).toMatchObject({
      code: 'preprocess_failed',
      details: { step: 'dereverb', materialId: b.id, file: 'b.wav' },
    })
    expect(failed.error!.message).toContain('去混响')
    expect(failed.error!.message).toContain('b.wav')
    expect(failed.error!.message).toContain(`cannot process ${b.id}.wav`)
    // 脚本的原始输出放在 details 里，不拼进给人看的话。
    expect(failed.error!.details.stderr).toContain('Traceback')
    expect(await h.dataset(dataset.characterId)).toMatchObject({ status: 'idle', sliceCount: 0, pendingMaterialCount: 2 })
    expect(a.id).not.toBe(b.id)
  })

  it('继续（重试任务）：已完成的步骤不重做，出错那步里已处理完的素材也不重做', async () => {
    const { dataset, a, b } = await twoMaterials()
    h.fake({ failFiles: { 'dereverb.py': [`${b.id}.wav`] } })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')

    h.fake({ failFiles: {} })
    const before = readFakeCalls(h.root).length
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    const done = await h.waitTask(failed.id)
    expect(done.status).toBe('succeeded')
    const ran = clean(before)
    // 去背景音两份都做完了，不再跑；去混响里 a 在出错前已经做完交回，只补 b；切片、识别两份一次做完。
    expect(ran.map(([script]) => script)).toEqual(['dereverb.py', 'slice.py', 'asr.py'])
    expect(ran[0]![1]).toEqual([`${b.id}/${b.id}.wav`])
    expect(ran[1]![1]).toEqual([`${a.id}/${a.id}.wav`, `${b.id}/${b.id}.wav`])
    expect(await h.dataset(dataset.characterId)).toMatchObject({ sliceCount: 5, pendingMaterialCount: 0, unreviewedCount: 5 })
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(slices.map((slice: { materialId: number }) => slice.materialId)).toEqual([a.id, a.id, a.id, b.id, b.id])
  })

  it('取消后继续同样只做没做完的：取消前已经做完的那份留下', async () => {
    const { dataset, a, b } = await twoMaterials()
    h.fake({ stepMs: 400 })
    const started = await h.preprocess(dataset.id)
    const log = async () => (await h.request(`/api/tasks/${started.taskId}/log`)).body.lines.join('\n') as string
    // 去背景音第一份做完、第二份还在做时取消。
    for (const deadline = Date.now() + 10000; !(await log()).includes('去背景音：b.wav（第 2/2 份）'); ) {
      if (Date.now() > deadline) throw new Error('去背景音没有做到第二份')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await h.send('POST', `/api/tasks/${started.taskId}/cancel`)
    await h.waitTask(started.taskId!, (task) => task.status === 'cancelled')
    h.fake({ stepMs: 0 })
    const before = readFakeCalls(h.root).length
    expect((await h.send('POST', `/api/tasks/${started.taskId}/retry`)).status).toBe(202)
    expect((await h.waitTask(started.taskId!)).status).toBe('succeeded')
    const separate = clean(before).filter(([script]) => script === 'separate.py')
    expect(separate).toEqual([['separate.py', [`${b.id}/${b.id}.wav`]]])
    expect(a.id).not.toBe(b.id)
  })

  it('重新发起清洗是另一个任务，从头做，不沿用之前任务留下的结果', async () => {
    const { dataset } = await twoMaterials()
    h.fake({ failFiles: { 'dereverb.py': ['nobody.wav'] } })
    h.fake({ failScript: 'dereverb.py' })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')
    h.fake({ failScript: undefined, failFiles: {} })
    const before = readFakeCalls(h.root).length
    const again = await h.preprocess(dataset.id)
    expect(again.taskId).not.toBe(failed.id)
    expect((await h.waitTask(again.taskId!)).status).toBe('succeeded')
    // 两份放在一起，一次做完。
    const separate = calls(before).filter((call) => call.script === 'separate.py')
    expect(separate).toHaveLength(1)
    expect(separate[0]!.inputs).toHaveLength(2)
  })

  it('出错后删掉出错的素材，继续就只做剩下的', async () => {
    const { dataset, a, b } = await twoMaterials()
    h.fake({ failFiles: { 'separate.py': [`${b.id}.wav`] } })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')
    expect((await h.send('DELETE', `/api/materials/${b.id}`)).status).toBe(204)
    h.fake({ failFiles: {} })
    expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
    expect((await h.waitTask(failed.id)).status).toBe('succeeded')
    const slices = (await h.request(`/api/datasets/${dataset.id}/slices`)).body.items
    expect(slices.every((slice: { materialId: number }) => slice.materialId === a.id)).toBe(true)
    expect(slices).toHaveLength(3)
  })
})

describe('跳过 POST /api/datasets/{id}/preprocess/skip', () => {
  const skip = (id: number, body?: unknown) => h.send('POST', `/api/datasets/${id}/preprocess/skip`, body)

  it('202：把失败的可跳过步骤从任务里去掉，上一步的产出直接交给下一步，继续做完', async () => {
    const { dataset, b } = await twoMaterials()
    h.fake({ failFiles: { 'dereverb.py': [`${b.id}.wav`] } })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')

    const before = readFakeCalls(h.root).length
    const reply = await skip(dataset.id, { step: 'dereverb' })
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({ id: dataset.id, status: 'preprocessing', taskId: failed.id })
    const done = await h.waitTask(failed.id)
    expect(done.status).toBe('succeeded')
    expect(done.steps.map((step) => step.id)).toEqual(['separate', 'slice', 'asr'])
    // 去混响不再跑，切片接的是去背景音的产出；切片、识别都是两份一次做完。
    expect(calls(before).map((call) => call.script)).toEqual(['slice.py', 'asr.py'])
    expect(await h.dataset(dataset.characterId)).toMatchObject({ sliceCount: 5, pendingMaterialCount: 0 })
  })

  it('202：切片可以跳过，失败后跳过去接着做识别', async () => {
    const { dataset } = await twoMaterials()
    h.fake({ failScript: 'slice.py' })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')
    h.fake({ failScript: undefined })
    const before = readFakeCalls(h.root).length
    const reply = await skip(dataset.id, { step: 'slice' })
    expect(reply.status).toBe(202)
    const done = await h.waitTask(failed.id)
    expect(done.status).toBe('succeeded')
    expect(done.steps.map((step) => step.id)).toEqual(['separate', 'dereverb', 'asr'])
    expect(calls(before).map((call) => call.script)).toEqual(['asr.py'])
    expect(await h.dataset(dataset.characterId)).toMatchObject({ pendingMaterialCount: 0 })
  })

  it('422 preprocess_step_required：不可跳过的步骤', async () => {
    const { dataset } = await twoMaterials()
    h.fake({ failScript: 'asr.py' })
    const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(failed.status).toBe('failed')
    h.fake({ failScript: undefined })
    const reply = await skip(dataset.id, { step: 'asr' })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('preprocess_step_required')
    expect((await h.task(failed.id)).steps.map((step) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
  })

  it('422 unknown_preprocess_step：不是这个任务里还没做完的步骤', async () => {
    const { dataset } = await twoMaterials()
    h.fake({ failScript: 'slice.py' })
    await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    h.fake({ failScript: undefined })
    for (const step of ['nope', 'separate']) {
      const reply = await skip(dataset.id, { step })
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('unknown_preprocess_step')
    }
  })

  it('409 task_not_retryable：没清洗过，或最近一次清洗没有失败、取消', async () => {
    const { dataset } = await twoMaterials()
    const none = await skip(dataset.id, { step: 'dereverb' })
    expect(none.status).toBe(409)
    expect(none.body.code).toBe('task_not_retryable')
    const ok = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
    expect(ok.status).toBe('succeeded')
    expect((await skip(dataset.id, { step: 'dereverb' })).body.code).toBe('task_not_retryable')
  })

  it('400：请求体不对；404：数据集不存在', async () => {
    const { dataset } = await twoMaterials()
    expect((await skip(dataset.id)).status).toBe(400)
    expect((await skip(dataset.id, {})).status).toBe(400)
    expect((await skip(dataset.id, { step: 3 })).status).toBe(400)
    const missing = await skip(9999, { step: 'dereverb' })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('dataset_not_found')
  })

  it('422 preprocess_step_required：任务里最后一步不能跳过，即使它本身可以跳过', async () => {
    expect((await h.setPlugin('tail-probe', true)).status).toBe(200)
    try {
      const { dataset } = await twoMaterials()
      tailFails = true
      const failed = await h.waitTask((await h.preprocess(dataset.id)).taskId!)
      expect(failed.steps.at(-1)).toMatchObject({ id: 'tail', status: 'failed' })
      const reply = await skip(dataset.id, { step: 'tail' })
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('preprocess_step_required')
      tailFails = false
      expect((await h.send('POST', `/api/tasks/${failed.id}/retry`)).status).toBe(202)
      expect((await h.waitTask(failed.id)).status).toBe('succeeded')
      expect(await h.dataset(dataset.characterId)).toMatchObject({ sliceCount: 5 })
    } finally {
      await h.setPlugin('tail-probe', false)
    }
  })
})
