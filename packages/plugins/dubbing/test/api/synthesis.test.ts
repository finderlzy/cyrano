// 逐句合成的接口，对着 docs/api.md 第 9.2、9.4 节：
// 一批只启动一次推理服务、改文字后自动重合成、模型删了给出明确错误、同一工程同时只有一个合成任务。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DubbingDetail, Task } from '@cyrano/shared'
import { sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let reference: { id: number }
let model: { id: number }

beforeAll(async () => {
  h = await startHarness()
  character = await h.character()
  reference = await h.reference(character.id)
  model = await h.model(character.id, '合成模型')
})

afterAll(async () => {
  await h.close()
})

async function projectWithDefaults(
  defaults: { characterId?: number; modelId?: number; referenceId?: number } = {},
): Promise<DubbingDetail> {
  const project = await h.createProject({ characterId: defaults.characterId ?? character.id })
  await h.send('PATCH', `/api/dubbings/${project.id}`, {
    modelId: defaults.modelId ?? model.id,
    referenceId: defaults.referenceId ?? reference.id,
  })
  await h.importSrt(project.id, sampleSrt)
  return h.project(project.id)
}

/** 发起整批合成并等它结束，返回任务和工程。 */
async function synthesizeAll(dubbing: DubbingDetail): Promise<Task> {
  const reply = await h.synthesize(dubbing.id)
  expect(reply.status).toBe(202)
  expect(reply.body.lineIds).toHaveLength(3)
  const task = await h.waitTask(reply.body.taskId)
  expect(task.status).toBe('succeeded')
  return task
}

describe('整批合成', () => {
  it('三句放进一个任务，推理服务只启动一次；进度按句数报', async () => {
    const before = await h.serviceStarts()
    const project = await projectWithDefaults()
    const reply = await h.synthesize(project.id)
    expect(reply.status).toBe(202)

    const task = await h.task(reply.body.taskId)
    expect(task.type).toBe('dubbing')
    expect(task.target).toEqual({ type: 'dubbing', id: project.id })
    expect(task.belongsTo).toEqual({ type: 'dubbing', id: project.id })
    expect(task.steps.map((step) => step.id)).toEqual(['synthesize'])
    const done = await h.waitTask(task.id)
    expect(done.status).toBe('succeeded')
    expect(await h.serviceStarts()).toBe(before + 1)

    const detail = await h.project(project.id)
    expect(detail.readyLineCount).toBe(3)
    expect(detail.incompleteLineCount).toBe(0)
    // 每句合成出 2 秒：第一句 0 到 2 盖到第二句的 1.5，第二句 1.5 到 3.5 盖到第三句的 3。
    expect(detail.overlapCount).toBe(2)
    expect(detail.timeline.map((line) => line.overlap)).toEqual([true, true, false])

    const lines = await h.lines(project.id)
    expect(lines.items.map((line) => line.state)).toEqual(['ready', 'ready', 'ready'])
    expect(lines.items.map((line) => line.audioDuration)).toEqual([2, 2, 2])
    const audio = await h.request(`/api/dubbings/${project.id}/lines/${lines.items[0]!.id}/audio`)
    expect(audio.status).toBe(200)
    expect(audio.body.subarray(0, 4).toString()).toBe('RIFF')
  })

  it('改文字、换参考音频自动重新合成这一句；只改开始时间不重合成', async () => {
    const project = await projectWithDefaults()
    await synthesizeAll(project)
    const before = await h.serviceStarts()
    const [first, second] = (await h.lines(project.id)).items

    const changed = await h.patchLine(project.id, first!.id, { text: '改过的文字' })
    expect(changed.status).toBe(200)
    expect(changed.body.taskId).toBeGreaterThan(0)
    expect((await h.waitTask(changed.body.taskId)).status).toBe('succeeded')
    expect((await h.line(project.id, first!.id)).state).toBe('ready')
    expect(await h.serviceStarts()).toBe(before)

    const moved = await h.patchLine(project.id, first!.id, { start: 0.2 })
    expect(moved.body.taskId).toBeNull()
    expect((await h.line(project.id, first!.id)).state).toBe('ready')

    const anotherReference = await h.reference(character.id, '另一条参考')
    const swapped = await h.patchLine(project.id, second!.id, { referenceId: anotherReference.id })
    expect(swapped.body.taskId).toBeGreaterThan(0)
    expect((await h.waitTask(swapped.body.taskId)).status).toBe('succeeded')
    expect((await h.line(project.id, second!.id)).effectiveReferenceId).toBe(anotherReference.id)

    const silent = await h.patchLine(project.id, second!.id, { voice: 'silent' })
    expect(silent.body.taskId).toBeNull()
    expect(silent.body.line.state).toBe('silent')
  })

  it('模型删了：工程照常，句子标出原因，合成给出明确错误', async () => {
    const other = await h.character('另一个角色')
    const otherReference = await h.reference(other.id)
    const otherModel = await h.model(other.id, '会被删的模型')
    const project = await projectWithDefaults({
      characterId: other.id,
      modelId: otherModel.id,
      referenceId: otherReference.id,
    })
    await synthesizeAll(project)

    expect((await h.request(`/api/gsv/models/${otherModel.id}`, { method: 'DELETE' })).status).toBe(204)
    const detail = await h.project(project.id)
    expect(detail.lineCount).toBe(3)
    // 已经生成且没变过的音频还能导出，只是不能再重新合成。
    expect(detail.incompleteLineCount).toBe(0)
    expect(detail.timeline.every((line) => line.state === 'ready')).toBe(true)
    const line = await h.line(project.id, detail.timeline[0]!.id)
    expect(line.unavailableReason).toContain('模型')

    const reply = await h.synthesize(project.id, { lineIds: [detail.timeline[0]!.id] })
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('dubbing_line_unavailable')
    expect(reply.body.details.lines[0].reason).toContain('模型')
  })

  it('同一工程同时只能有一个合成任务；运行中不能改台词、不能删工程；取消后能重试', async () => {
    const other = await h.character('慢角色')
    const otherReference = await h.reference(other.id)
    const slow = await h.model(other.id, '慢模型', { loadMs: 1200 })
    const project = await projectWithDefaults({
      characterId: other.id,
      modelId: slow.id,
      referenceId: otherReference.id,
    })

    const first = await h.synthesize(project.id)
    expect(first.status).toBe(202)
    const again = await h.synthesize(project.id)
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('dubbing_busy')
    expect(again.body.details.taskId).toBe(first.body.taskId)

    const line = (await h.lines(project.id)).items[0]!
    const edit = await h.patchLine(project.id, line.id, { text: '运行中改字' })
    expect(edit.status).toBe(409)
    expect(edit.body.code).toBe('resource_in_use')
    expect((await h.request(`/api/dubbings/${project.id}`, { method: 'DELETE' })).status).toBe(409)

    const cancelled = await h.request(`/api/tasks/${first.body.taskId}/cancel`, { method: 'POST' })
    expect(cancelled.status).toBe(200)
    expect((await h.waitTask(first.body.taskId)).status).toBe('cancelled')

    const retried = await h.request(`/api/tasks/${first.body.taskId}/retry`, { method: 'POST' })
    expect(retried.status).toBe(202)
    expect((await h.waitTask(retried.body.id)).status).toBe('succeeded')
    expect((await h.project(project.id)).readyLineCount).toBe(3)
  })

  it('关掉 GSV 声音来源插件：已生成的还能导出，待合成的不能合成，界面按钮消失', async () => {
    const generated = await projectWithDefaults()
    await synthesizeAll(generated)
    const pending = await projectWithDefaults()

    expect((await h.setPlugin('dubbing-gsv', false)).status).toBe(200)
    // 字幕配音只能用逐句合成的来源，剩下的变声来源它用不了。
    const remaining = (await h.request('/api/dubbings/voice-sources')).body as Array<{ id: string; scope: string }>
    expect(remaining.map((source) => [source.id, source.scope])).toEqual([['rvc', 'track']])
    // 已生成的句子仍然可以导出，只是不能再重新合成。
    const done = await h.project(generated.id)
    expect(done.lineCount).toBe(3)
    expect(done.incompleteLineCount).toBe(0)
    expect(done.timeline.every((line) => line.state === 'ready')).toBe(true)
    // 还没合成的句子因为来源插件关了，不能合成。
    const waiting = await h.project(pending.id)
    expect(waiting.incompleteLineCount).toBe(3)
    const reply = await h.synthesize(pending.id)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('dubbing_voice_source_unavailable')

    expect((await h.setPlugin('dubbing-gsv', true)).status).toBe(200)
    expect((await h.project(generated.id)).readyLineCount).toBe(3)
    expect((await h.project(pending.id)).incompleteLineCount).toBe(3)
  })
})
