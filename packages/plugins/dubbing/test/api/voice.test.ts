// 变声配音的接口，对着 docs/api.md 第 10 节：
// 识别生成台词、整条音轨变声一次再按句切开、逐句换成 GSV 或静音、改字幕不让变声过期、导出。
// 计算容器里的识别和 RVC 脚本是替身（替身把输入音轨原样当变声结果），混音和导出用宿主上真的 ffmpeg。
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFake as installFakeAsr } from '@cyrano/plugin-asr/testing'
import { readFakeCalls, updateFakeGsvBehaviour } from '@cyrano/plugin-gsv/testing'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'
import type { DubbingDetail, DubbingLine, RvcModel } from '@cyrano/shared'
import { makeVideo, sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let reference: { id: number }
let gsvModel: { id: number }
let rvcModel: RvcModel

beforeAll(async () => {
  h = await startHarness()
  installFakeRvc(h.root)
  installFakeAsr(h.root)
  character = await h.character()
  reference = await h.reference(character.id)
  gsvModel = await h.model(character.id, 'GSV 模型')
  rvcModel = await importRvcModel(character.id, '变声模型')
})

afterAll(async () => {
  await h.close()
})

async function importRvcModel(characterId: number, name: string): Promise<RvcModel> {
  const form = new FormData()
  form.append('characterId', String(characterId))
  form.append('name', name)
  form.append('file', new Blob(['RVC-40K-v2']), 'voice.pth')
  const reply = await h.request('/api/rvc/models/import', { method: 'POST', body: form })
  expect(reply.status, JSON.stringify(reply.body)).toBe(201)
  return reply.body as RvcModel
}

const convertCalls = () => readFakeCalls(h.root).filter((call) => call.script === 'convert.py').length

/** 新建变声配音工程，并去掉新建时自动选上的角色默认变声模型（回到“还没选变声模型”）。 */
async function bareVoiceProject(): Promise<DubbingDetail> {
  const project = await h.createProject({ characterId: character.id, kind: 'voice' })
  const cleared = await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: null })
  expect(cleared.status).toBe(200)
  return cleared.body
}

/** 新建变声配音工程并识别出三句台词。 */
async function recognizedProject(): Promise<DubbingDetail> {
  const project = await bareVoiceProject()
  const reply = await h.send('POST', `/api/dubbings/${project.id}/recognize`, {})
  expect(reply.status, JSON.stringify(reply.body)).toBe(202)
  expect((await h.waitTask(reply.body.taskId)).status).toBe('succeeded')
  return h.project(project.id)
}

/** 变声：发起、等结束。 */
async function convert(id: number): Promise<void> {
  const reply = await h.synthesize(id, { source: 'rvc' })
  expect(reply.status, JSON.stringify(reply.body)).toBe(202)
  expect((await h.waitTask(reply.body.taskId)).status).toBe('succeeded')
}

async function lineStates(id: number): Promise<string[]> {
  return (await h.lines(id)).items.map((line) => line.state)
}

describe('新建变声配音工程', () => {
  it('变声配音工程能建；没有音轨的视频不行；类型只认两种', async () => {
    const project = await h.createProject({ characterId: character.id, kind: 'voice' })
    expect(project).toMatchObject({
      kind: 'voice',
      // 新建时变声模型取角色的默认变声模型。
      conversionModelId: rvcModel.id,
      pitchShift: null,
      conversion: null,
      lineCount: 0,
    })

    const silentVideo = makeVideo(join(h.root, 'fixtures', '无声.mp4'), 4, false)
    const reply = await h.form(
      '/api/dubbings',
      { title: '无声', characterId: String(character.id), kind: 'voice' },
      { file: silentVideo },
    )
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('dubbing_video_invalid')
  })

  it('变声的模型和变调只有变声配音工程能设，变调要是整数', async () => {
    const subtitle = await h.createProject({ characterId: character.id })
    const rejected = await h.send('PATCH', `/api/dubbings/${subtitle.id}`, { conversionModelId: rvcModel.id })
    expect(rejected.status).toBe(422)
    expect(rejected.body.code).toBe('invalid_parameter')

    const voice = await h.createProject({ characterId: character.id, kind: 'voice' })
    for (const pitchShift of [1.5, 25, -25, '3']) {
      const bad = await h.send('PATCH', `/api/dubbings/${voice.id}`, { pitchShift })
      expect(bad.status, String(pitchShift)).toBe(422)
      expect(bad.body.code).toBe('invalid_parameter')
    }
    const ok = await h.send('PATCH', `/api/dubbings/${voice.id}`, { conversionModelId: rvcModel.id, pitchShift: -4 })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ conversionModelId: rvcModel.id, pitchShift: -4 })
    const auto = await h.send('PATCH', `/api/dubbings/${voice.id}`, { pitchShift: null })
    expect(auto.body.pitchShift).toBeNull()
  })

  it('字幕配音不能用整条音轨变声的来源', async () => {
    const subtitle = await h.createProject({ characterId: character.id })
    await h.importSrt(subtitle.id, sampleSrt)
    const line = (await h.lines(subtitle.id)).items[0]!
    const reply = await h.patchLine(subtitle.id, line.id, { voice: 'rvc' })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('dubbing_voice_source_unknown')
  })
})

describe('识别生成台词', () => {
  it('台词来源里有从音轨识别的一种；识别在任务里跑，每句带时间和文字', async () => {
    const sources = (await h.request('/api/dubbings/line-sources')).body as Array<{
      id: string
      input: string
      extensions: string[]
    }>
    expect(sources.find((source) => source.id === 'asr')).toMatchObject({ input: 'audio', extensions: [] })
    expect(sources.find((source) => source.id === 'srt')).toMatchObject({ input: 'file' })

    const project = await bareVoiceProject()
    const reply = await h.send('POST', `/api/dubbings/${project.id}/recognize`, {})
    expect(reply.status).toBe(202)
    const task = await h.task(reply.body.taskId)
    expect(task.type).toBe('dubbing-recognize')
    expect(task.belongsTo).toEqual({ type: 'dubbing', id: project.id })
    expect(task.steps.map((step) => step.id)).toEqual(['extract', 'recognize'])
    expect((await h.waitTask(task.id)).status).toBe('succeeded')

    const detail = await h.project(project.id)
    expect(detail.lineCount).toBe(3)
    const lines = (await h.lines(project.id)).items
    expect(lines.map((line) => [line.start, line.end, line.text])).toEqual([
      [0, 1, '识别的第一句'],
      [1.5, 2.5, '识别的第二句'],
      [3, 4, '识别的第三句'],
    ])
    // 没选变声模型，默认的声音来源是变声。
    expect(lines.every((line) => line.voice === null && line.voiceSource === 'rvc' && line.state === 'missing')).toBe(true)
    expect(lines[0]!.unavailableReason).toContain('变声模型')
  })

  it('已有台词表要确认才替换；不认识的来源、要文件的来源、没有声音的视频都明确拒绝', async () => {
    const project = await recognizedProject()
    const again = await h.send('POST', `/api/dubbings/${project.id}/recognize`, {})
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('dubbing_lines_exist')
    expect(again.body.details.count).toBe(3)

    const replaced = await h.send('POST', `/api/dubbings/${project.id}/recognize`, { replace: true })
    expect(replaced.status).toBe(202)
    expect((await h.waitTask(replaced.body.taskId)).status).toBe('succeeded')

    const unknown = await h.send('POST', `/api/dubbings/${project.id}/recognize`, { source: 'srt', replace: true })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('dubbing_line_source_unknown')
    expect(unknown.body.details.available).toEqual(['asr'])

    // 识别来源不能当导入文件的来源。
    const imported = await h.form(
      `/api/dubbings/${project.id}/import`,
      { source: 'asr', replace: 'true' },
      { file: join(h.root, 'fixtures', '测试视频.mp4') },
    )
    expect(imported.status).toBe(422)
    expect(imported.body.code).toBe('dubbing_line_source_unknown')
  })

  it('识别失败任务失败、台词表不动；识别不出东西返回明确错误', async () => {
    const project = await recognizedProject()
    updateFakeGsvBehaviour(h.root, { asrFail: true })
    try {
      const failed = await h.send('POST', `/api/dubbings/${project.id}/recognize`, { replace: true })
      expect(failed.status).toBe(202)
      const task = await h.waitTask(failed.body.taskId)
      expect(task.status).toBe('failed')
      expect((await h.project(project.id)).lineCount).toBe(3)
    } finally {
      updateFakeGsvBehaviour(h.root, { asrFail: false })
    }

    updateFakeGsvBehaviour(h.root, { asrSegments: [{ start: 0, end: 1, text: '  ' }] })
    try {
      const empty = await h.send('POST', `/api/dubbings/${project.id}/recognize`, { replace: true })
      const task = await h.waitTask(empty.body.taskId)
      expect(task.status).toBe('failed')
      expect(task.error?.code).toBe('dubbing_nothing_recognized')
      expect((await h.project(project.id)).lineCount).toBe(3)
    } finally {
      updateFakeGsvBehaviour(h.root, { asrSegments: undefined })
    }
  })
})

describe('整条音轨变声再按句切开', () => {
  it('没选模型不能变声；选了模型和变调后一次变完，每句从变好的音轨上切出来', async () => {
    const project = await recognizedProject()
    const refused = await h.synthesize(project.id, { source: 'rvc' })
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('dubbing_line_unavailable')
    expect(refused.body.details.lines[0].reason).toContain('变声模型')

    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id, pitchShift: 5 })
    const before = convertCalls()
    const reply = await h.synthesize(project.id, { source: 'rvc' })
    expect(reply.status).toBe(202)
    expect(reply.body.lineIds).toHaveLength(3)
    const task = await h.waitTask(reply.body.taskId)
    expect(task.type).toBe('dubbing')
    expect(task.status).toBe('succeeded')
    // 整条音轨只发给变声一次，不是一句一次。
    expect(convertCalls()).toBe(before + 1)

    const lines = (await h.lines(project.id)).items
    expect(lines.map((line) => line.state)).toEqual(['ready', 'ready', 'ready'])
    for (const line of lines) {
      expect(line.audioDuration).toBeCloseTo(line.end - line.start, 2)
      expect(line.overlap).toBe(false)
    }
    const audio = await h.request(`/api/dubbings/${project.id}/lines/${lines[0]!.id}/audio`)
    expect(audio.status).toBe(200)
    expect(audio.type).toContain('audio/wav')

    const detail = await h.project(project.id)
    expect(detail.readyLineCount).toBe(3)
    expect(detail.conversion).toMatchObject({ pitchShift: 5, current: true })
  })

  it('自动变调：记下建议值和两个音高中位数；改了变调，各句过期、要重新变声', async () => {
    const project = await recognizedProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id })
    await convert(project.id)
    const first = (await h.project(project.id)).conversion
    // 导入的模型没有音高中位数，没有建议值，自动时按不变调。
    expect(first).toMatchObject({ pitchShift: 0, suggestedPitchShift: null, modelPitchMedian: null, current: true })
    const calls = convertCalls()

    const changed = await h.send('PATCH', `/api/dubbings/${project.id}`, { pitchShift: -3 })
    expect(changed.body.conversion.current).toBe(false)
    expect(changed.body.incompleteLineCount).toBe(3)
    expect(await lineStates(project.id)).toEqual(['stale', 'stale', 'stale'])

    await convert(project.id)
    expect(convertCalls()).toBe(calls + 1)
    expect((await h.project(project.id)).conversion).toMatchObject({ pitchShift: -3, current: true })
    expect(await lineStates(project.id)).toEqual(['ready', 'ready', 'ready'])
  })

  it('改字幕的文字不让变好的声音过期，也不自动重变；变声的句子位置不能挪', async () => {
    const project = await recognizedProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id, pitchShift: 0 })
    await convert(project.id)
    const line = (await h.lines(project.id)).items[0]!

    const edited = await h.patchLine(project.id, line.id, { text: '改过的字幕' })
    expect(edited.status).toBe(200)
    expect(edited.body.taskId).toBeNull()
    expect(edited.body.line.text).toBe('改过的字幕')
    expect(edited.body.line.state).toBe('ready')

    const moved = await h.patchLine(project.id, line.id, { start: 0.5 })
    expect(moved.status).toBe(422)
    expect(moved.body.code).toBe('invalid_parameter')
  })
})

describe('每句三选一：保留变声、换成 GSV、静音', () => {
  it('换成 GSV 合成再换回来：换回来只切不重变；静音的句子不参与', async () => {
    const project = await recognizedProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id, pitchShift: 0 })
    await convert(project.id)
    const calls = convertCalls()
    const [first, second, third] = (await h.lines(project.id)).items as [DubbingLine, DubbingLine, DubbingLine]

    // 第二句换成 GSV：这一句已有变声的音频，所以自动补合成。
    const toGsv = await h.patchLine(project.id, second.id, {
      voice: 'gsv',
      modelId: gsvModel.id,
      referenceId: reference.id,
    })
    expect(toGsv.status, JSON.stringify(toGsv.body)).toBe(200)
    expect(toGsv.body.taskId).not.toBeNull()
    expect((await h.waitTask(toGsv.body.taskId)).status).toBe('succeeded')
    const gsvLine = await h.line(project.id, second.id)
    expect(gsvLine).toMatchObject({ state: 'ready', voiceSource: 'gsv' })
    expect(gsvLine.audioDuration).toBeCloseTo(2, 1)
    // 换成 GSV 的句子位置可以挪。
    expect((await h.patchLine(project.id, second.id, { start: 1.6 })).status).toBe(200)
    // 另两句不受影响。
    expect(await h.line(project.id, first.id)).toMatchObject({ state: 'ready', voiceSource: 'rvc' })

    // 第三句静音。
    const silent = await h.patchLine(project.id, third.id, { voice: 'silent' })
    expect(silent.body.line.state).toBe('silent')

    // 第二句换回变声：变好的整条音轨还在，只切不重变。
    const back = await h.patchLine(project.id, second.id, { voice: null })
    expect(back.body.taskId).not.toBeNull()
    expect((await h.waitTask(back.body.taskId)).status).toBe('succeeded')
    expect((await h.line(project.id, second.id)).state).toBe('ready')
    expect(convertCalls()).toBe(calls)
  })

  it('变声配音里变声和 GSV 并存时，各按各的来源发起；不点名来源就拒绝混在一批', async () => {
    const project = await recognizedProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, {
      conversionModelId: rvcModel.id,
      pitchShift: 0,
      modelId: gsvModel.id,
      referenceId: reference.id,
    })
    const [, second] = (await h.lines(project.id)).items as [DubbingLine, DubbingLine, DubbingLine]
    // 还没有音频，换来源不会自动合成。
    const toGsv = await h.patchLine(project.id, second.id, { voice: 'gsv' })
    expect(toGsv.body.taskId).toBeNull()

    const mixed = await h.synthesize(project.id)
    expect(mixed.status).toBe(409)
    expect(mixed.body.code).toBe('dubbing_line_unavailable')

    await convert(project.id)
    expect(await lineStates(project.id)).toEqual(['ready', 'pending', 'ready'])
    const gsv = await h.synthesize(project.id, { source: 'gsv' })
    expect(gsv.status).toBe(202)
    expect(gsv.body.lineIds).toEqual([second.id])
    expect((await h.waitTask(gsv.body.taskId)).status).toBe('succeeded')
    expect(await lineStates(project.id)).toEqual(['ready', 'ready', 'ready'])
  })
})

describe('导出与插件开关', () => {
  it('变声的、GSV 的、静音的句子一起导出成片、音轨和字幕', async () => {
    const project = await recognizedProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, {
      conversionModelId: rvcModel.id,
      pitchShift: 0,
      modelId: gsvModel.id,
      referenceId: reference.id,
    })
    await convert(project.id)
    const [, second, third] = (await h.lines(project.id)).items as [DubbingLine, DubbingLine, DubbingLine]
    const toGsv = await h.patchLine(project.id, second.id, { voice: 'gsv' })
    expect((await h.waitTask(toGsv.body.taskId)).status).toBe('succeeded')
    await h.patchLine(project.id, third.id, { voice: 'silent' })

    const reply = await h.export(project.id, { originalVolume: 0 })
    expect(reply.status, JSON.stringify(reply.body)).toBe(202)
    expect((await h.waitTask(reply.body.taskId)).status).toBe('succeeded')
    const record = (await h.request(`/api/dubbings/${project.id}/exports/${reply.body.id}`)).body
    expect(record.files.map((file: { kind: string }) => file.kind)).toEqual(['video', 'audio', 'subtitle'])
    const subtitle = await h.request(`/api/dubbings/${project.id}/exports/${reply.body.id}/download?kind=subtitle`)
    expect(subtitle.body.toString()).toContain('识别的第一句')
  })

  it('关掉 RVC 变声插件：已变好的句子照常可以导出，不能重新变声，变声配音的默认来源随之没有', async () => {
    const project = await recognizedProject()
    await h.send('PATCH', `/api/dubbings/${project.id}`, { conversionModelId: rvcModel.id, pitchShift: 0 })
    await convert(project.id)

    expect((await h.setPlugin('dubbing-rvc', false)).status).toBe(200)
    try {
      const sources = (await h.request('/api/dubbings/voice-sources')).body as Array<{ id: string }>
      expect(sources.map((source) => source.id)).toEqual(['gsv'])
      const detail = await h.project(project.id)
      expect(detail.incompleteLineCount).toBe(0)
      expect(detail.timeline.every((line) => line.state === 'ready')).toBe(true)
      // 文字改了也不过期：关掉插件后还认得它是整条音轨变声的那一类。
      const line = (await h.lines(project.id)).items[0]!
      const edited = await h.patchLine(project.id, line.id, { text: '插件关了以后改字' })
      expect(edited.status).toBe(200)
      expect(edited.body.line.state).toBe('ready')
      expect(edited.body.line.unavailableReason).toContain('没有可用的声音来源插件')
    } finally {
      expect((await h.setPlugin('dubbing-rvc', true)).status).toBe(200)
    }
    expect((await h.project(project.id)).readyLineCount).toBe(3)
  })
})
