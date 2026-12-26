// 配音页重做要的后端行为，对着 docs/api.md 第 10 节：
// 逐句出声方式（变声、TTS、静音三选一，或恢复跟随默认）、已过期的原因、生成所有需要重新生成的、
// 边合成边听（已完成几句/共几句）、每句最近 5 版生成历史。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFake as installFakeAsr } from '@cyrano/plugin-asr/testing'
import { updateFakeGsvBehaviour } from '@cyrano/plugin-gsv/testing'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'
import type { DubbingDetail, DubbingLineVersion, RvcModel } from '@cyrano/shared'
import { startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let rvcModel: RvcModel

beforeAll(async () => {
  h = await startHarness()
  installFakeRvc(h.root)
  installFakeAsr(h.root)
  character = await h.character()
  await h.reference(character.id)
  await h.model(character.id, 'GSV 模型')
  const form = new FormData()
  form.append('characterId', String(character.id))
  form.append('name', '变声模型')
  form.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
  const imported = await h.request('/api/rvc/models/import', { method: 'POST', body: form })
  expect(imported.status).toBe(201)
  rvcModel = imported.body as RvcModel
})

afterAll(async () => {
  await h.close()
})

function srt(count: number, textOf: (index: number) => string = (index) => `第${index + 1}句`): string {
  const stamp = (seconds: number) => `00:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')},000`
  return Array.from({ length: count }, (_, index) => `${index + 1}\n${stamp(index * 3)} --> ${stamp(index * 3 + 1)}\n${textOf(index)}\n`).join('\n')
}

/** 视频加字幕的工程：默认模型和参考音频取角色的。 */
async function subtitleProject(count = 3, textOf?: (index: number) => string): Promise<DubbingDetail> {
  const reply = await h.createMaterial({
    material: 'video-subtitle',
    characterId: character.id,
    files: { file: h.video, subtitle: h.srtFile(srt(count, textOf)) },
  })
  expect(reply.status, JSON.stringify(reply.body)).toBe(201)
  return reply.body as DubbingDetail
}

/** 视频里有自己的台词的工程，识别出三句。 */
async function voiceProject(): Promise<DubbingDetail> {
  const reply = await h.createMaterial({ material: 'video-voice', characterId: character.id, files: { file: h.video } })
  expect(reply.status, JSON.stringify(reply.body)).toBe(201)
  const recognize = await h.send('POST', `/api/dubbings/${reply.body.id}/recognize`, {})
  expect(recognize.status, JSON.stringify(recognize.body)).toBe(202)
  expect((await h.waitTask(recognize.body.taskId)).status).toBe('succeeded')
  return h.project(reply.body.id)
}

async function regenerate(id: number): Promise<{ taskId: number; lineIds: number[]; count: number }> {
  const reply = await h.send('POST', `/api/dubbings/${id}/regenerate`)
  expect(reply.status, JSON.stringify(reply.body)).toBe(202)
  expect((await h.waitTask(reply.body.taskId)).status).toBe('succeeded')
  return reply.body
}

const states = async (id: number) => (await h.lines(id)).items.map((line) => line.state)

describe('逐句设置声音：变声、TTS、静音三选一，或恢复跟随默认', () => {
  it('台词带出声方式：跟随默认时 voiceCategory 为空，category 是实际的', async () => {
    const project = await voiceProject()
    const [line] = (await h.lines(project.id)).items
    expect(line).toMatchObject({
      voice: null,
      voiceCategory: null,
      category: 'convert',
      categoryLabel: '变声',
    })
    expect(project.stats.voices).toEqual({ convert: 3, tts: 0, silent: 0 })
  })

  it('选 TTS、变声、静音；选了就是单独设置；恢复默认回到跟随', async () => {
    const project = await voiceProject()
    const [first, second, third] = (await h.lines(project.id)).items

    const tts = await h.patchLine(project.id, first!.id, { voice: 'tts' })
    expect(tts.status, JSON.stringify(tts.body)).toBe(200)
    expect(tts.body.line).toMatchObject({ voice: 'gsv', voiceCategory: 'tts', category: 'tts', categoryLabel: 'TTS' })

    const silent = await h.patchLine(project.id, second!.id, { voice: 'silent' })
    expect(silent.body.line).toMatchObject({ voice: 'silent', voiceCategory: 'silent', category: 'silent', categoryLabel: '静音', state: 'silent' })

    // 选的就是默认那一项，也算单独设置。
    const convert = await h.patchLine(project.id, third!.id, { voice: 'convert' })
    expect(convert.body.line).toMatchObject({ voice: 'rvc', voiceCategory: 'convert', category: 'convert' })

    const detail = await h.project(project.id)
    expect(detail.stats.voices).toEqual({ convert: 1, tts: 1, silent: 1 })

    const restored = await h.patchLine(project.id, first!.id, { voice: null })
    expect(restored.body.line).toMatchObject({ voice: null, voiceCategory: null, category: 'convert' })
  })

  it('也认得来源编号；不认识的、字幕配音里选变声，都是 422', async () => {
    const project = await voiceProject()
    const [line] = (await h.lines(project.id)).items
    expect((await h.patchLine(project.id, line!.id, { voice: 'gsv' })).body.line.voiceCategory).toBe('tts')
    const unknown = await h.patchLine(project.id, line!.id, { voice: 'bogus' })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('dubbing_voice_source_unknown')

    const subtitle = await subtitleProject()
    const [subtitleLine] = (await h.lines(subtitle.id)).items
    for (const voice of ['convert', 'rvc']) {
      const reply = await h.patchLine(subtitle.id, subtitleLine!.id, { voice })
      expect(reply.status, voice).toBe(422)
      expect(reply.body.code).toBe('dubbing_voice_source_unknown')
    }
  })

  it('改工程的默认出声方式：跟随默认的句子跟着变，单独设置的不变', async () => {
    const project = await voiceProject()
    const [first, second, third] = (await h.lines(project.id)).items
    await h.patchLine(project.id, second!.id, { voice: 'convert' })
    await h.patchLine(project.id, third!.id, { voice: 'silent' })

    const changed = await h.send('PATCH', `/api/dubbings/${project.id}`, { defaultVoice: 'tts' })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect(changed.body).toMatchObject({ defaultVoice: 'tts', defaultVoiceLabel: 'TTS' })
    expect(changed.body.stats.voices).toEqual({ convert: 1, tts: 1, silent: 1 })
    expect(await h.line(project.id, first!.id)).toMatchObject({ voiceCategory: null, category: 'tts' })
    expect(await h.line(project.id, second!.id)).toMatchObject({ voiceCategory: 'convert', category: 'convert' })
    expect(await h.line(project.id, third!.id)).toMatchObject({ voiceCategory: 'silent', category: 'silent' })

    const back = await h.send('PATCH', `/api/dubbings/${project.id}`, { defaultVoice: null })
    expect(back.body.defaultVoice).toBe('convert')
  })

  it('默认出声方式不认识、没有自己录音却选变声，都是 422', async () => {
    const subtitle = await subtitleProject()
    const noConvert = await h.send('PATCH', `/api/dubbings/${subtitle.id}`, { defaultVoice: 'convert' })
    expect(noConvert.status).toBe(422)
    expect(noConvert.body.code).toBe('dubbing_voice_source_unknown')
    const bad = await h.send('PATCH', `/api/dubbings/${subtitle.id}`, { defaultVoice: 'loud' })
    expect(bad.status).toBe(422)
    expect(bad.body.code).toBe('dubbing_voice_source_unknown')
  })

  it('换默认出声方式后，已经生成的跟随默认的句子成为已过期，原因是换了声音', async () => {
    const project = await voiceProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id })
    const [, second] = (await h.lines(project.id)).items
    await h.patchLine(project.id, second!.id, { voice: 'convert' })
    const done = await h.synthesize(project.id, { source: 'rvc' })
    expect((await h.waitTask(done.body.taskId)).status).toBe('succeeded')
    expect(await states(project.id)).toEqual(['ready', 'ready', 'ready'])

    await h.send('PATCH', `/api/dubbings/${project.id}`, { defaultVoice: 'tts' })
    const lines = (await h.lines(project.id)).items
    expect(lines.map((line) => line.state)).toEqual(['stale', 'ready', 'stale'])
    expect(lines[0]).toMatchObject({ staleReasons: ['voice'], staleLabel: '换了声音' })
    expect(lines[1]).toMatchObject({ staleReasons: [], staleLabel: null })
  })
})

describe('关掉声音来源的插件，对应的出声方式随之消失', () => {
  it('声音来源列表带出声方式；关掉变声插件，变声不能选、默认出声方式为空；开回来恢复', async () => {
    const sources = (await h.request('/api/dubbings/voice-sources')).body as Array<Record<string, unknown>>
    expect(sources.map((item) => [item.id, item.category, item.categoryLabel])).toEqual([
      ['gsv', 'tts', 'TTS'],
      ['rvc', 'convert', '变声'],
    ])

    const project = await voiceProject()
    expect(project.voiceCategories.map((item) => item.category)).toEqual(['convert', 'tts', 'silent'])
    expect((await h.setPlugin('dubbing-rvc', false)).status).toBe(200)
    const off = await h.project(project.id)
    expect(off.voiceCategories.map((item) => item.category)).toEqual(['tts', 'silent'])
    expect(off).toMatchObject({ defaultVoice: null, defaultVoiceLabel: null })
    const line = (await h.lines(project.id)).items[0]!
    expect(line).toMatchObject({ category: null, categoryLabel: null, synthesizable: false })
    const refused = await h.patchLine(project.id, line.id, { voice: 'convert' })
    expect(refused.status).toBe(422)
    expect(refused.body.code).toBe('dubbing_voice_source_unknown')
    expect((await h.setPlugin('dubbing-rvc', true)).status).toBe(200)
    expect((await h.project(project.id)).defaultVoice).toBe('convert')
  })

  it('整批合成的响应带句数', async () => {
    const project = await subtitleProject(3)
    const reply = await h.synthesize(project.id)
    expect(reply.status).toBe(202)
    expect(reply.body.count).toBe(3)
    expect((await h.waitTask(reply.body.taskId)).status).toBe('succeeded')
  })
})

describe('已过期带上原因', () => {
  it('换了默认参考音频、模型：原因分别是换了参考音频、换了模型，可以同时有几项', async () => {
    const project = await subtitleProject()
    await regenerate(project.id)
    expect(await states(project.id)).toEqual(['ready', 'ready', 'ready'])

    const another = await h.reference(character.id, '另一条参考')
    await h.send('PATCH', `/api/dubbings/${project.id}`, { referenceId: another.id })
    let lines = (await h.lines(project.id)).items
    expect(lines.map((line) => [line.state, line.staleReasons, line.staleLabel])).toEqual([
      ['stale', ['reference'], '换了参考音频'],
      ['stale', ['reference'], '换了参考音频'],
      ['stale', ['reference'], '换了参考音频'],
    ])

    const otherModel = await h.model(character.id, '另一个模型')
    await h.send('PATCH', `/api/dubbings/${project.id}`, { modelId: otherModel.id })
    lines = (await h.lines(project.id)).items
    expect(lines[0]).toMatchObject({ staleReasons: ['model', 'reference'], staleLabel: '换了模型、换了参考音频' })
  })

  it('改了文字，不自动补时停在已过期：原因是改了文字；regenerate 不是布尔值 400', async () => {
    const project = await subtitleProject()
    await regenerate(project.id)
    const [first] = (await h.lines(project.id)).items
    const edited = await h.patchLine(project.id, first!.id, { text: '改过了', regenerate: false })
    expect(edited.status).toBe(200)
    expect(edited.body.taskId).toBeNull()
    expect(edited.body.line).toMatchObject({ state: 'stale', staleReasons: ['text'], staleLabel: '改了文字', synthesizable: true, needsRegenerate: true })
    const bad = await h.patchLine(project.id, first!.id, { text: '再改', regenerate: 'no' })
    expect(bad.status).toBe(400)
  })

  it('改了文字：来源插件关了不能自动重新生成，这一句保留为已过期，原因是改了文字', async () => {
    const project = await subtitleProject()
    await regenerate(project.id)
    expect((await h.setPlugin('dubbing-gsv', false)).status).toBe(200)
    const [first] = (await h.lines(project.id)).items
    const edited = await h.patchLine(project.id, first!.id, { text: '改过了' })
    expect(edited.status).toBe(200)
    expect(edited.body.taskId).toBeNull()
    expect(edited.body.line).toMatchObject({ state: 'stale', staleReasons: ['text'], staleLabel: '改了文字', synthesizable: false })
    expect((await h.setPlugin('dubbing-gsv', true)).status).toBe(200)
    // 插件开回来后，这一句能重新生成，也算在“需要重新生成”里。
    expect((await h.project(project.id)).regenerateCount).toBe(1)
  })
})

describe('生成所有需要重新生成的', () => {
  it('只做没生成过的、已过期的、出错的；返回句数；做完再点就没有可做的', async () => {
    const project = await subtitleProject(6, (index) => (index === 4 ? '会失败[fail]' : `第${index + 1}句`))
    expect(project.regenerateCount).toBe(6)
    const lines = (await h.lines(project.id)).items
    await h.patchLine(project.id, lines[0]!.id, { voice: 'silent' })
    expect((await h.project(project.id)).regenerateCount).toBe(5)

    const first = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    expect(first.status, JSON.stringify(first.body)).toBe(202)
    expect(first.body.count).toBe(5)
    expect(first.body.lineIds).toHaveLength(5)
    expect(first.body.lineIds).not.toContain(lines[0]!.id)
    const task = await h.waitTask(first.body.taskId)
    expect(task.status).toBe('succeeded')

    // 一句失败：记下原因，仍算需要重新生成。
    const after = (await h.lines(project.id)).items
    expect(after.map((line) => line.state)).toEqual(['silent', 'ready', 'ready', 'ready', 'pending', 'ready'])
    expect(after[4]!.error).toBeTruthy()
    expect(after[4]).toMatchObject({ needsRegenerate: true })
    expect((await h.project(project.id)).regenerateCount).toBe(1)

    // 把出错的句子改好：只重新生成这一句（改字会自动补，所以先看它已不在出错状态）。
    const fixed = await h.patchLine(project.id, after[4]!.id, { text: '改好了' })
    expect(fixed.status).toBe(200)
    expect(fixed.body.taskId).toBeNull()
    expect((await h.project(project.id)).regenerateCount).toBe(1)
    const second = await regenerate(project.id)
    expect(second.count).toBe(1)
    expect(second.lineIds).toEqual([after[4]!.id])
    expect(await states(project.id)).toEqual(['silent', 'ready', 'ready', 'ready', 'ready', 'ready'])

    const nothing = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    expect(nothing.status).toBe(409)
    expect(nothing.body.code).toBe('dubbing_nothing_to_synthesize')
  })

  it('改了几句文字、换了几句声音（不自动补）后，只重新生成这几句，别的句子的版本不动', async () => {
    const project = await subtitleProject(6)
    await regenerate(project.id)
    const lines = (await h.lines(project.id)).items
    expect(lines.every((line) => line.versionCount === 1)).toBe(true)

    // 界面把重新生成留给用户一次批量做：改动时带 regenerate: false，句子停在已过期。
    const another = await h.reference(character.id, '为重做准备的参考')
    for (const [index, body] of [
      [1, { text: '改了第二句' }],
      [3, { referenceId: another.id }],
      [4, { voice: 'silent' }],
    ] as const) {
      const reply = await h.patchLine(project.id, lines[index]!.id, { ...body, regenerate: false })
      expect(reply.status, JSON.stringify(reply.body)).toBe(200)
      expect(reply.body.taskId).toBeNull()
    }
    const detail = await h.project(project.id)
    expect(detail.regenerateCount).toBe(2)
    expect((await h.lines(project.id)).items.map((line) => line.state)).toEqual(['ready', 'stale', 'ready', 'stale', 'silent', 'ready'])

    const result = await regenerate(project.id)
    expect(result.count).toBe(2)
    expect(result.lineIds).toEqual([lines[1]!.id, lines[3]!.id])
    const after = (await h.lines(project.id)).items
    expect(after.map((line) => line.state)).toEqual(['ready', 'ready', 'ready', 'ready', 'silent', 'ready'])
    expect(after.map((line) => line.versionCount)).toEqual([1, 2, 1, 2, 1, 1])
  })

  it('没有可做的、已经有任务在跑，都返回明确的错误', async () => {
    const project = await subtitleProject(3)
    await regenerate(project.id)
    const nothing = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    expect(nothing.status).toBe(409)
    expect(nothing.body.code).toBe('dubbing_nothing_to_synthesize')

    const fresh = await subtitleProject(3)
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 400 })
    await h.host.ctx.get('gsv')?.stop()
    const running = await h.send('POST', `/api/dubbings/${fresh.id}/regenerate`)
    expect(running.status).toBe(202)
    const busy = await h.send('POST', `/api/dubbings/${fresh.id}/regenerate`)
    expect(busy.status).toBe(409)
    expect(busy.body.code).toBe('dubbing_busy')
    expect(busy.body.details.taskId).toBe(running.body.taskId)
    expect((await h.waitTask(running.body.taskId)).status).toBe('succeeded')
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 0 })
    await h.host.ctx.get('gsv')?.stop()
  })

  it('变声和 TTS 的句子混在一起：一个任务做完，每种来源只调一次', async () => {
    const project = await voiceProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id })
    const lines = (await h.lines(project.id)).items
    await h.patchLine(project.id, lines[1]!.id, { voice: 'tts' })
    expect((await h.project(project.id)).regenerateCount).toBe(3)

    const plain = await h.synthesize(project.id)
    expect(plain.status).toBe(409)
    expect(plain.body.code).toBe('dubbing_line_unavailable')

    const result = await regenerate(project.id)
    expect(result.count).toBe(3)
    const after = (await h.lines(project.id)).items
    expect(after.map((line) => [line.state, line.voiceSource])).toEqual([
      ['ready', 'rvc'],
      ['ready', 'gsv'],
      ['ready', 'rvc'],
    ])
  })

  it('现在不能合成的句子（没有模型）不算在需要重新生成里，一键生成时跳过', async () => {
    const bare = await h.character('没有模型的角色')
    const reply = await h.createMaterial({ material: 'script', characterId: bare.id, text: '甲。乙。' })
    const project = reply.body as DubbingDetail
    expect(project.regenerateCount).toBe(0)
    expect(project.stats.states.missing).toBe(2)
    const nothing = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    expect(nothing.status).toBe(409)
    expect(nothing.body.code).toBe('dubbing_nothing_to_synthesize')
    const lines = (await h.lines(project.id)).items
    expect(lines[0]).toMatchObject({ state: 'missing', synthesizable: false, needsRegenerate: false })
  })
})

describe('边合成边听', () => {
  it('任务进度带已完成几句/共几句；合成好一句就能查到、能试听，没轮到的还是合成中', async () => {
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 300 })
    await h.host.ctx.get('gsv')?.stop()
    const project = await subtitleProject(6)
    const started = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    expect(started.status).toBe(202)
    const taskId = started.body.taskId as number
    expect((await h.project(project.id)).activeTaskId).toBe(taskId)

    let observed = false
    const deadline = Date.now() + 30_000
    for (;;) {
      const task = await h.task(taskId)
      const step = task.steps[0]!
      if (step.completed !== null && step.completed >= 1 && step.completed < 6) {
        expect(step.total).toBe(6)
        const lines = (await h.lines(project.id)).items
        const ready = lines.filter((line) => line.state === 'ready')
        const waiting = lines.filter((line) => line.state === 'synthesizing')
        // 进度和台词表各读各的，台词表只会更靠前，不会落后于任务里已完成的数。
        if (ready.length >= 1 && waiting.length >= 1) {
          const audio = await h.request(`/api/dubbings/${project.id}/lines/${ready[0]!.id}/audio`)
          expect(audio.status).toBe(200)
          expect(audio.body.subarray(0, 4).toString()).toBe('RIFF')
          const notYet = await h.request(`/api/dubbings/${project.id}/lines/${waiting[0]!.id}/audio`)
          expect(notYet.status).toBe(404)
          observed = true
          break
        }
      }
      if (!['queued', 'running'].includes(task.status)) break
      if (Date.now() > deadline) throw new Error('等待超时')
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    expect(observed).toBe(true)
    const finished = await h.waitTask(taskId)
    expect(finished.steps[0]).toMatchObject({ completed: 6, total: 6, status: 'done' })
    expect((await h.project(project.id)).activeTaskId).toBeNull()
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 0 })
    await h.host.ctx.get('gsv')?.stop()
  })

  it('取消后再重试：已经合成好的不再合成', async () => {
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 300 })
    await h.host.ctx.get('gsv')?.stop()
    const project = await subtitleProject(6)
    const started = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    const taskId = started.body.taskId as number
    for (;;) {
      const task = await h.task(taskId)
      if ((task.steps[0]!.completed ?? 0) >= 2) break
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    expect((await h.request(`/api/tasks/${taskId}/cancel`, { method: 'POST' })).status).toBe(200)
    expect((await h.waitTask(taskId)).status).toBe('cancelled')
    // 取消时正在合成的那一句可能还会存下来，等它落定再数。
    await new Promise((resolve) => setTimeout(resolve, 800))
    const mid = await states(project.id)
    const doneBefore = mid.filter((state) => state === 'ready').length
    expect(doneBefore).toBeGreaterThanOrEqual(2)
    expect(doneBefore).toBeLessThan(6)
    expect((await h.project(project.id)).regenerateCount).toBe(6 - doneBefore)

    const retried = await h.request(`/api/tasks/${taskId}/retry`, { method: 'POST' })
    expect(retried.status).toBe(202)
    const done = await h.waitTask(retried.body.id)
    expect(done.status).toBe('succeeded')
    expect(done.steps[0]).toMatchObject({ completed: 6 - doneBefore, total: 6 - doneBefore })
    expect(await states(project.id)).toEqual(Array(6).fill('ready'))
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 0 })
    await h.host.ctx.get('gsv')?.stop()
  })
})

describe('强制重新生成和通用重试', () => {
  it('点名重新生成后取消，再用任务的“重试”：排队和运行时没做完的显示合成中，已就绪的也照样重做、只做一次', async () => {
    const project = await subtitleProject(4)
    await regenerate(project.id)
    expect(await states(project.id)).toEqual(Array(4).fill('ready'))

    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 300 })
    await h.host.ctx.get('gsv')?.stop()
    const lineIds = (await h.lines(project.id)).items.map((line) => line.id)
    const started = await h.send('POST', `/api/dubbings/${project.id}/synthesize`, { lineIds })
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const taskId = started.body.taskId as number
    // 刚发起：点名的句子虽然已经就绪，也都显示合成中。
    expect(await states(project.id)).toEqual(Array(4).fill('synthesizing'))
    for (;;) {
      const task = await h.task(taskId)
      if ((task.steps[0]!.completed ?? 0) >= 1) break
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    expect((await h.request(`/api/tasks/${taskId}/cancel`, { method: 'POST' })).status).toBe(200)
    expect((await h.waitTask(taskId)).status).toBe('cancelled')
    await new Promise((resolve) => setTimeout(resolve, 800))
    // 取消后没有任务在做，旧音频还在，都显示就绪。
    expect(await states(project.id)).toEqual(Array(4).fill('ready'))
    const redone = (await h.lines(project.id)).items.filter((line) => line.versionCount === 2).map((line) => line.id)
    expect(redone.length).toBeGreaterThanOrEqual(1)
    expect(redone.length).toBeLessThan(4)

    const retried = await h.request(`/api/tasks/${taskId}/retry`, { method: 'POST' })
    expect(retried.status).toBe(202)
    // 重试排队或运行中：这个任务里还没重做的句子显示合成中，已经重做过的显示就绪。
    const during = (await h.lines(project.id)).items
    for (const line of during) {
      expect(line.state, `第 ${line.index + 1} 句`).toBe(redone.includes(line.id) ? 'ready' : 'synthesizing')
    }
    const done = await h.waitTask(taskId)
    expect(done.status).toBe('succeeded')
    expect(done.steps[0]).toMatchObject({ completed: 4 - redone.length, total: 4 - redone.length })
    // 每句都正好重做了一次：没有因为“已就绪”被跳过，也没有重复做。
    const after = (await h.lines(project.id)).items
    expect(after.map((line) => [line.state, line.versionCount])).toEqual(Array(4).fill(['ready', 2]))
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 0 })
    await h.host.ctx.get('gsv')?.stop()
  })
})

describe('生成历史', () => {
  async function versionsOf(id: number, lineId: number): Promise<DubbingLineVersion[]> {
    const reply = await h.request(`/api/dubbings/${id}/lines/${lineId}/versions`)
    expect(reply.status, JSON.stringify(reply.body)).toBe(200)
    return reply.body as DubbingLineVersion[]
  }

  it('每次生成留一版，新的自动选中；列出、试听、选一版；选了旧版状态按旧版算', async () => {
    const project = await subtitleProject(3)
    await regenerate(project.id)
    const [first] = (await h.lines(project.id)).items
    expect(first).toMatchObject({ versionCount: 1 })
    const one = await versionsOf(project.id, first!.id)
    expect(one).toHaveLength(1)
    expect(one[0]).toMatchObject({ selected: true, matchesCurrent: true, text: '第1句', category: 'tts', categoryLabel: 'TTS' })
    expect(one[0]!.audioDuration).toBeCloseTo(2, 1)
    expect(first!.versionId).toBe(one[0]!.id)

    // 改文字自动重生成，得到第二版并自动选中。
    const edited = await h.patchLine(project.id, first!.id, { text: '改过的第一句' })
    expect((await h.waitTask(edited.body.taskId)).status).toBe('succeeded')
    const two = await versionsOf(project.id, first!.id)
    expect(two.map((version) => [version.text, version.selected, version.matchesCurrent])).toEqual([
      ['改过的第一句', true, true],
      ['第1句', false, false],
    ])

    const audio = await h.request(`/api/dubbings/${project.id}/lines/${first!.id}/versions/${two[1]!.id}/audio`)
    expect(audio.status).toBe(200)
    expect(audio.type).toContain('audio/wav')
    expect(audio.body.subarray(0, 4).toString()).toBe('RIFF')

    // 选旧的一版：这一句的状态按旧版合成时的文字重新算，变成已过期（改了文字）。
    const selected = await h.send('POST', `/api/dubbings/${project.id}/lines/${first!.id}/versions/${two[1]!.id}/select`)
    expect(selected.status, JSON.stringify(selected.body)).toBe(200)
    expect(selected.body.line).toMatchObject({ versionId: two[1]!.id, state: 'stale', staleLabel: '改了文字' })
    expect((await versionsOf(project.id, first!.id)).map((version) => version.selected)).toEqual([false, true])
    // 选回新的一版，又可以导出。
    const back = await h.send('POST', `/api/dubbings/${project.id}/lines/${first!.id}/versions/${two[0]!.id}/select`)
    expect(back.body.line).toMatchObject({ versionId: two[0]!.id, state: 'ready' })
  })

  it('每句只留最近 5 版，超出的删最旧的；导出用选中的那一版', async () => {
    const project = await subtitleProject(1)
    await regenerate(project.id)
    const [line] = (await h.lines(project.id)).items
    for (let round = 1; round <= 6; round++) {
      const edited = await h.patchLine(project.id, line!.id, { text: `第${round + 1}次` })
      expect((await h.waitTask(edited.body.taskId)).status).toBe('succeeded')
    }
    const versions = await versionsOf(project.id, line!.id)
    expect(versions).toHaveLength(5)
    expect(versions.map((version) => version.text)).toEqual(['第7次', '第6次', '第5次', '第4次', '第3次'])
    expect((await h.line(project.id, line!.id)).versionCount).toBe(5)
    // 最旧的几版的音频随之删掉。
    const gone = await h.request(`/api/dubbings/${project.id}/lines/${line!.id}/versions/${versions[0]!.id - 5}/audio`)
    expect(gone.status).toBe(404)
    expect(gone.body.code).toBe('dubbing_line_version_not_found')

    // 选旧版，导出用它：字幕里是当前的文字，音频用选中的那一版。
    const old = versions[3]!
    expect((await h.send('POST', `/api/dubbings/${project.id}/lines/${line!.id}/versions/${old.id}/select`)).status).toBe(200)
    const exported = await h.export(project.id, { allowIncomplete: true })
    expect(exported.status, JSON.stringify(exported.body)).toBe(202)
    expect((await h.waitTask(exported.body.taskId)).status).toBe('succeeded')
  })

  it('不存在的版本 404；工程在合成时不能选版本；别的句子的版本不能拿来用', async () => {
    const project = await subtitleProject(2)
    await regenerate(project.id)
    const [first, second] = (await h.lines(project.id)).items
    const version = (await versionsOf(project.id, first!.id))[0]!

    const missing = await h.send('POST', `/api/dubbings/${project.id}/lines/${first!.id}/versions/99999/select`)
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('dubbing_line_version_not_found')
    const wrongLine = await h.send('POST', `/api/dubbings/${project.id}/lines/${second!.id}/versions/${version.id}/select`)
    expect(wrongLine.status).toBe(404)
    expect(wrongLine.body.code).toBe('dubbing_line_version_not_found')
    const noLine = await h.request(`/api/dubbings/${project.id}/lines/99999/versions`)
    expect(noLine.status).toBe(404)
    expect(noLine.body.code).toBe('dubbing_line_not_found')
    const noProject = await h.request(`/api/dubbings/99999/lines/1/versions`)
    expect(noProject.status).toBe(404)
    expect(noProject.body.code).toBe('dubbing_not_found')

    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 300 })
    await h.host.ctx.get('gsv')?.stop()
    const another = await h.reference(character.id, '为版本准备的参考')
    await h.send('PATCH', `/api/dubbings/${project.id}`, { referenceId: another.id })
    const running = await h.send('POST', `/api/dubbings/${project.id}/regenerate`)
    expect(running.status).toBe(202)
    const busy = await h.send('POST', `/api/dubbings/${project.id}/lines/${first!.id}/versions/${version.id}/select`)
    expect(busy.status).toBe(409)
    expect(busy.body.code).toBe('resource_in_use')
    expect((await h.waitTask(running.body.taskId)).status).toBe('succeeded')
    updateFakeGsvBehaviour(h.root, { ttsDelayMs: 0 })
    await h.host.ctx.get('gsv')?.stop()
  })

  it('整表替换台词后，旧台词的版本一起删', async () => {
    const project = await subtitleProject(2)
    await regenerate(project.id)
    const [line] = (await h.lines(project.id)).items
    const replaced = await h.importSrt(project.id, srt(1), true)
    expect(replaced.status).toBe(200)
    const gone = await h.request(`/api/dubbings/${project.id}/lines/${line!.id}/versions`)
    expect(gone.status).toBe(404)
  })
})

describe('生成出来明显偏短', () => {
  it('比按字数估的短很多时给出提示，正常的短句不提示', async () => {
    const project = await subtitleProject(2, (index) =>
      index === 0 ? '这是一句很长很长的台词，念起来要好几秒钟才念得完。' : '好。',
    )
    await regenerate(project.id)
    const [long, short] = (await h.lines(project.id)).items
    expect(long!.warning).toContain('可能没念完')
    expect(short!.warning).toBeNull()
  })
})
