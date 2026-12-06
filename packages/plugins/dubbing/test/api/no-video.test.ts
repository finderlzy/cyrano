// 没有画面的工程：文稿和音频，对着 docs/api.md 第 10 节。
// 文稿的句子按合成出来的长短依次往后排，改了某句后面的跟着挪；音频和文稿都只导出配音音轨和字幕。
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFake as installFakeAsr } from '@cyrano/plugin-asr/testing'
import { updateFakeGsvBehaviour } from '@cyrano/plugin-gsv/testing'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'
import type { DubbingDetail, DubbingExport, RvcModel } from '@cyrano/shared'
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
  rvcModel = (await h.request('/api/rvc/models/import', { method: 'POST', body: form })).body as RvcModel
})

afterAll(async () => {
  await h.close()
})

const secondsOf = (file: string) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }))

async function scriptProject(text = '甲甲甲甲。乙乙乙乙。丙丙丙丙。'): Promise<DubbingDetail> {
  const reply = await h.createMaterial({ material: 'script', characterId: character.id, text })
  expect(reply.status, JSON.stringify(reply.body)).toBe(201)
  return reply.body
}

async function generate(id: number): Promise<void> {
  const reply = await h.send('POST', `/api/dubbings/${id}/regenerate`)
  expect(reply.status, JSON.stringify(reply.body)).toBe(202)
  expect((await h.waitTask(reply.body.taskId)).status).toBe('succeeded')
}

/** 导出并下载成文件，返回记录和各文件的路径。 */
async function exportFiles(id: number, name: string) {
  const exported = await h.export(id, { allowIncomplete: true })
  expect(exported.status, JSON.stringify(exported.body)).toBe(202)
  const task = await h.waitTask(exported.body.taskId)
  expect(task.status, JSON.stringify(task.error)).toBe('succeeded')
  const record = (await h.request(`/api/dubbings/${id}/exports/${exported.body.id}`)).body as DubbingExport
  const dir = join(h.root, 'out', name)
  mkdirSync(dir, { recursive: true })
  const paths: Record<string, string> = {}
  for (const kind of ['audio', 'subtitle']) {
    const reply = await h.request(`/api/dubbings/${id}/exports/${record.id}/download?kind=${kind}`)
    expect(reply.status).toBe(200)
    paths[kind] = join(dir, kind === 'audio' ? '配音.wav' : '字幕.srt')
    writeFileSync(paths[kind]!, reply.body)
  }
  return { record, task, paths, exportId: record.id }
}

describe('文稿工程：按合成出来的长短依次往后排', () => {
  it('生成后每句换成真实的长度，句间留 0.3 秒，没有重叠', async () => {
    const project = await scriptProject()
    expect((await h.lines(project.id)).items.every((line) => line.estimated)).toBe(true)

    await generate(project.id)
    const lines = (await h.lines(project.id)).items
    // 替身每句合成 2 秒。
    expect(lines.map((line) => [line.start, line.end, line.estimated, line.overlap])).toEqual([
      [0, 2, false, false],
      [2.3, 4.3, false, false],
      [4.6, 6.6, false, false],
    ])
    const detail = await h.project(project.id)
    expect(detail.duration).toBeCloseTo(6.6, 3)
    expect(detail.stats).toMatchObject({ lineCount: 3, duration: detail.duration })
    expect(detail.timeline.map((entry) => [entry.start, entry.end])).toEqual([[0, 2], [2.3, 4.3], [4.6, 6.6]])
  })

  it('某一句重新生成后变长，后面的句子跟着挪；改文字但没重新生成时位置不动', async () => {
    const project = await scriptProject()
    await generate(project.id)
    const [first] = (await h.lines(project.id)).items

    // 只改文字、不重新生成：已有的音频长度没变，位置不动。
    expect((await h.patchLine(project.id, first!.id, { text: '改过的甲。', regenerate: false })).status).toBe(200)
    expect((await h.lines(project.id)).items.map((line) => line.start)).toEqual([0, 2.3, 4.6])

    updateFakeGsvBehaviour(h.root, { ttsSeconds: 3 })
    await h.host.ctx.get('gsv')?.stop()
    await generate(project.id)
    const lines = (await h.lines(project.id)).items
    expect(lines.map((line) => [line.start, line.end])).toEqual([[0, 3], [3.3, 5.3], [5.6, 7.6]])
    updateFakeGsvBehaviour(h.root, { ttsSeconds: 2 })
    await h.host.ctx.get('gsv')?.stop()
  })

  it('静音一句：它只占估出来的一小段，后面的跟着往前挪', async () => {
    const project = await scriptProject()
    await generate(project.id)
    const [first] = (await h.lines(project.id)).items
    expect((await h.patchLine(project.id, first!.id, { voice: 'silent' })).status).toBe(200)
    const lines = (await h.lines(project.id)).items
    expect(lines[0]).toMatchObject({ state: 'silent', start: 0, estimated: true })
    expect(lines[1]!.start).toBeCloseTo(lines[0]!.end + 0.3, 3)
  })

  it('导出音频和字幕两个文件，没有成片；配音音轨和排下来的总长一样长，字幕用排好的时间', async () => {
    const project = await scriptProject()
    await generate(project.id)
    const { record, task, paths } = await exportFiles(project.id, 'script')
    expect(task.steps.map((step) => step.id)).toEqual(['audio', 'subtitle'])
    expect(record.files!.map((file) => file.kind)).toEqual(['audio', 'subtitle'])
    expect(secondsOf(paths.audio!)).toBeCloseTo(6.6, 0)
    const subtitle = execFileSync('cat', [paths.subtitle!], { encoding: 'utf8' })
    expect(subtitle).toContain('00:00:02,300 --> 00:00:04,300')
    expect(subtitle).toContain('甲甲甲甲。')

    const video = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=video`)
    expect(video.status).toBe(404)
    expect(video.body.code).toBe('dubbing_file_missing')
  })

  it('预听：只有配音，没有原音轨', async () => {
    const project = await scriptProject()
    await generate(project.id)
    const reply = await h.send('POST', `/api/dubbings/${project.id}/preview`, { from: 1, seconds: 4 })
    expect(reply.status).toBe(200)
    expect(reply.type).toContain('audio/wav')
    const tooLate = await h.send('POST', `/api/dubbings/${project.id}/preview`, { from: 600 })
    expect(tooLate.status).toBe(422)
  })
})

describe('音频工程：按变声配音做，没有画面', () => {
  it('识别出台词、整条音轨变声、导出音频和字幕', async () => {
    const created = await h.createMaterial({ material: 'audio', characterId: character.id, files: { file: h.audio } })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const project = created.body as DubbingDetail
    expect(project.conversionModelId).toBe(rvcModel.id)

    const recognize = await h.send('POST', `/api/dubbings/${project.id}/recognize`, {})
    expect((await h.waitTask(recognize.body.taskId)).status).toBe('succeeded')
    const before = (await h.lines(project.id)).items
    expect(before).toHaveLength(3)
    expect(before.every((line) => line.category === 'convert')).toBe(true)

    await generate(project.id)
    const after = (await h.lines(project.id)).items
    expect(after.map((line) => line.state)).toEqual(['ready', 'ready', 'ready'])
    // 变声的句子位置跟着原声，不会被挪动。
    expect(after.map((line) => [line.start, line.end])).toEqual(before.map((line) => [line.start, line.end]))

    const { record, task, paths } = await exportFiles(project.id, 'audio')
    expect(task.steps.map((step) => step.id)).toEqual(['audio', 'subtitle'])
    expect(record.files!.map((file) => file.kind)).toEqual(['audio', 'subtitle'])
    expect(secondsOf(paths.audio!)).toBeCloseTo(project.duration, 0)
    const cues = (execFileSync('cat', [paths.subtitle!], { encoding: 'utf8' }).match(/-->/g) ?? []).length
    expect(cues).toBe(3)
  })
})
