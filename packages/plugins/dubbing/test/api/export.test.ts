// 导出的接口，对着 docs/api.md 第 9.6 节：
// 成片、配音音轨、字幕三个文件；成片的画面直接复制；还有不能出声的句子时要确认才能导出。
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DubbingDetail, DubbingExport, Task } from '@cyrano/shared'
import { sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let reference: { id: number }
let model: { id: number }
let fixtures: string

beforeAll(async () => {
  h = await startHarness()
  fixtures = join(h.root, 'export-fixtures')
  mkdirSync(fixtures, { recursive: true })
  character = await h.character()
  reference = await h.reference(character.id)
  model = await h.model(character.id, '导出模型')
})

afterAll(async () => {
  await h.close()
})

function write(name: string, data: Buffer | string): string {
  const file = join(fixtures, name)
  writeFileSync(file, data)
  return file
}

/** 找到 WAV 的 data 块，比较采样是不是全是静音。 */
function wavData(buffer: Buffer): Buffer {
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'data') return buffer.subarray(body, body + size)
    offset = body + size + (size % 2)
  }
  return Buffer.alloc(0)
}

function probe(file: string): any {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }),
  )
}

/** 只把视频流复制出来算一遍摘要；成片没重新编码时两者应完全一样。 */
function videoStreamDigest(file: string): string {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], {
    encoding: 'utf8',
  }).trim()
}

async function readyProject(): Promise<DubbingDetail> {
  const project = await h.createProject({ characterId: character.id })
  await h.send('PATCH', `/api/dubbings/${project.id}`, { modelId: model.id, referenceId: reference.id })
  await h.importSrt(project.id, sampleSrt)
  const synth = await h.synthesize(project.id)
  expect(synth.status).toBe(202)
  expect((await h.waitTask(synth.body.taskId)).status).toBe('succeeded')
  return h.project(project.id)
}

async function runExport(id: number, body: Record<string, unknown> = {}): Promise<{ record: DubbingExport; task: Task }> {
  const reply = await h.export(id, body)
  expect(reply.status).toBe(202)
  const task = await h.waitTask(reply.body.taskId)
  expect(task.status).toBe('succeeded')
  const record = (await h.request(`/api/dubbings/${id}/exports/${reply.body.id}`)).body as DubbingExport
  return { record, task }
}

describe('导出', () => {
  it('一次任务产出成片、配音音轨、字幕；成片的画面没有重新编码', async () => {
    const project = await readyProject()
    const reply = await h.export(project.id, { originalVolume: 0.4 })
    expect(reply.status).toBe(202)
    expect(reply.body.files).toBeNull()
    const task = await h.waitTask(reply.body.taskId)
    expect(task.type).toBe('export')
    expect(task.belongsTo).toEqual({ type: 'dubbing', id: project.id })
    expect(task.steps.map((step) => step.id)).toEqual(['audio', 'video', 'subtitle'])
    expect(task.status).toBe('succeeded')

    const record = (await h.request(`/api/dubbings/${project.id}/exports`)).body[0] as DubbingExport
    expect(record.status).toBe('succeeded')
    expect(record.files?.map((file) => file.kind)).toEqual(['video', 'audio', 'subtitle'])
    expect(record.files?.every((file) => file.size > 0)).toBe(true)

    const videoReply = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=video`)
    const audioReply = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=audio`)
    const subtitleReply = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=subtitle`)
    expect(videoReply.status).toBe(200)
    expect(audioReply.status).toBe(200)
    expect(subtitleReply.status).toBe(200)

    const output = write('output.mp4', videoReply.body)
    const audio = write('output.wav', audioReply.body)
    const videoInfo = probe(output)
    expect(videoInfo.streams.filter((stream: { codec_type: string }) => stream.codec_type === 'video')).toHaveLength(1)
    expect(videoInfo.streams.find((stream: { codec_type: string }) => stream.codec_type === 'video').codec_name).toBe('mpeg4')
    expect(Number(videoInfo.format.duration)).toBeCloseTo(project.duration, 0)
    expect(videoStreamDigest(output)).toBe(videoStreamDigest(h.video))

    const audioInfo = probe(audio)
    const audioStream = audioInfo.streams[0]
    expect(audioStream.codec_name).toBe('pcm_s16le')
    expect(Number(audioStream.sample_rate)).toBe(48000)
    expect(Number(audioStream.channels)).toBe(2)
    expect(Number(audioInfo.format.duration)).toBeCloseTo(project.duration, 0)

    // 字幕跟着配音的时长走：合成出的声音比原字幕长，字幕就延到声音结束。
    const subtitle = (subtitleReply.body as Buffer).toString('utf8')
    expect(subtitle).toContain('00:00:00,000 --> 00:00:02,000')
    expect(subtitle).toContain('第一句')
    expect(subtitle).toContain('00:00:01,500 --> 00:00:03,500')
    expect(subtitle).toContain('00:00:03,000 --> 00:00:05,000')
  })

  it('预听：从某个时间点混一小段原音轨和配音', async () => {
    const project = await readyProject()
    const reply = await h.request(`/api/dubbings/${project.id}/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 0, seconds: 4 }),
    })
    expect(reply.status).toBe(200)
    expect(reply.type).toContain('audio/wav')
    expect((reply.body as Buffer).subarray(0, 4).toString()).toBe('RIFF')
    const file = write('preview.wav', reply.body)
    expect(Number(probe(file).format.duration)).toBeCloseTo(4, 0)
  })

  it('还有不能出声的句子：先拒绝，确认后当没有配音导出', async () => {
    const other = await h.character('导出角色')
    const otherReference = await h.reference(other.id)
    const otherModel = await h.model(other.id, '导出用模型')
    const created = await h.createProject({ characterId: other.id })
    await h.send('PATCH', `/api/dubbings/${created.id}`, { modelId: otherModel.id, referenceId: otherReference.id })
    await h.importSrt(created.id, sampleSrt)
    // 故意不合成：还没有能出声的句子。
    const project = await h.project(created.id)

    const blocked = await h.export(project.id)
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('dubbing_lines_not_ready')
    expect(blocked.body.details.count).toBe(3)

    const { record } = await runExport(project.id, { allowIncomplete: true, originalVolume: 0 })
    expect(record.files).toHaveLength(3)
    const audioReply = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=audio`)
    const audio = audioReply.body as Buffer
    // 没有可用的配音，音轨整段是静音；但长度仍和视频一样。
    expect(wavData(audio).every((byte) => byte === 0)).toBe(true)
    expect(Number(probe(write('silent.wav', audio)).format.duration)).toBeCloseTo(project.duration, 0)

    const videoReply = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=video`)
    expect(videoStreamDigest(write('silent-output.mp4', videoReply.body))).toBe(videoStreamDigest(h.video))
  })

  it('字幕只为音轨里真有声音的句子延长：改成静音的句子按原字幕时间', async () => {
    const project = await readyProject()
    const [, second] = (await h.lines(project.id)).items
    expect((await h.patchLine(project.id, second!.id, { voice: 'silent' })).status).toBe(200)
    const { record } = await runExport(project.id)
    const subtitle = ((await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=subtitle`)).body as Buffer).toString('utf8')
    expect(subtitle).toContain('00:00:00,000 --> 00:00:02,000')
    expect(subtitle).toContain('00:00:01,500 --> 00:00:02,500')
    expect(subtitle).toContain('00:00:03,000 --> 00:00:05,000')
  })

  it('音量不合法、下载不存在的导出、kind 不认识都给出明确错误', async () => {
    const project = await readyProject()
    const bad = await h.export(project.id, { originalVolume: 3 })
    expect(bad.status).toBe(422)
    expect(bad.body.code).toBe('invalid_parameter')

    const missing = await h.request(`/api/dubbings/${project.id}/exports/99999/download?kind=video`)
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('dubbing_export_not_found')

    const { record } = await runExport(project.id)
    const unknown = await h.request(`/api/dubbings/${project.id}/exports/${record.id}/download?kind=cover`)
    expect(unknown.status).toBe(400)
  })
})
