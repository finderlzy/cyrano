// 配音工程和台词表的接口，对着 docs/api.md 第 9.1、9.2、9.3 节。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DubbingDetail } from '@cyrano/shared'
import { sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }
let reference: { id: number }
let model: { id: number }

beforeAll(async () => {
  h = await startHarness()
  character = await h.character()
  reference = await h.reference(character.id)
  model = await h.model(character.id, '默认模型')
})

afterAll(async () => {
  await h.close()
})

async function projectWith(lines = sampleSrt): Promise<DubbingDetail> {
  const project = await h.createProject({ characterId: character.id })
  await h.send('PATCH', `/api/dubbings/${project.id}`, { modelId: model.id, referenceId: reference.id })
  const imported = await h.importSrt(project.id, lines)
  expect(imported.status).toBe(200)
  return h.project(project.id)
}

describe('配音工程', () => {
  it('新建：表单带视频和角色；列表、详情、改名、默认模型和参考音频', async () => {
    const project = await h.createProject({ characterId: character.id })
    expect(project).toMatchObject({
      kind: 'subtitle',
      characterId: character.id,
      videoName: '测试视频.mp4',
      lineCount: 0,
      readyLineCount: 0,
      incompleteLineCount: 0,
      overlapCount: 0,
      // 新建时默认模型和参考音频取角色现有的（模型用默认的，参考音频用最新的）。
      modelId: model.id,
      referenceId: reference.id,
    })
    expect(project.duration).toBeCloseTo(12, 0)
    expect(project.timeline).toEqual([])

    const list = (await h.request('/api/dubbings')).body as DubbingDetail[]
    expect(list.map((item) => item.id)).toContain(project.id)

    const patched = await h.send('PATCH', `/api/dubbings/${project.id}`, {
      title: '改名了',
      modelId: model.id,
      referenceId: reference.id,
    })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ title: '改名了', modelId: model.id, referenceId: reference.id })

    const cleared = await h.send('PATCH', `/api/dubbings/${project.id}`, { modelId: null })
    expect(cleared.body.modelId).toBeNull()
  })

  it('视频能整段取，也能按范围取', async () => {
    const project = await h.createProject({ characterId: character.id })
    const full = await h.request(`/api/dubbings/${project.id}/video`)
    expect(full.status).toBe(200)
    expect(full.type).toContain('video/mp4')
    expect(full.body.subarray(4, 8).toString()).toBe('ftyp')

    const part = await h.request(`/api/dubbings/${project.id}/video`, { headers: { range: 'bytes=0-99' } })
    expect(part.status).toBe(206)
    expect(part.body).toHaveLength(100)
  })

  it('删除：工程、视频、台词和导出目录一起删掉', async () => {
    const project = await h.createProject({ characterId: character.id })
    const dir = join(h.dataDir, 'dubbings', String(project.id))
    expect(existsSync(dir)).toBe(true)
    expect((await h.request(`/api/dubbings/${project.id}`, { method: 'DELETE' })).status).toBe(204)
    expect(existsSync(dir)).toBe(false)
    const missing = await h.request(`/api/dubbings/${project.id}`)
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('dubbing_not_found')
  })

  it('工程类型只有字幕配音和变声配音，别的返回 422', async () => {
    const reply = await h.form(
      '/api/dubbings',
      { title: '别的', characterId: String(character.id), kind: 'music' },
      { file: h.video },
    )
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('dubbing_kind_unsupported')
    expect(reply.body.details.allowed).toEqual(['subtitle', 'voice'])
  })
})

describe('导入 srt', () => {
  it('导入后生成台词表，默认跟随工程的模型和参考音频', async () => {
    const project = await h.createProject({ characterId: character.id })
    await h.send('PATCH', `/api/dubbings/${project.id}`, { modelId: model.id, referenceId: reference.id })
    const reply = await h.importSrt(project.id, sampleSrt)
    expect(reply.status).toBe(200)
    expect(reply.body.imported).toBe(3)
    expect(reply.body.skipped).toBe(0)
    expect(reply.body.dubbing.timeline).toHaveLength(3)

    const lines = await h.lines(project.id)
    expect(lines.items.map((line) => line.text)).toEqual(['第一句', '第二句', '第三句'])
    expect(lines.items[0]).toMatchObject({
      start: 0,
      end: 1,
      voice: null,
      voiceSource: 'gsv',
      modelId: null,
      referenceId: null,
      effectiveModelId: model.id,
      effectiveReferenceId: reference.id,
      state: 'pending',
    })
  })

  it('已有台词表时要显式替换；替换后旧音频作废', async () => {
    const project = await projectWith()
    const synth = await h.synthesize(project.id)
    expect((await h.waitTask(synth.body.taskId)).status).toBe('succeeded')
    expect((await h.project(project.id)).readyLineCount).toBe(3)
    expect(existsSync(join(h.dataDir, 'dubbings', String(project.id), 'lines'))).toBe(true)

    const again = await h.importSrt(project.id, sampleSrt)
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('dubbing_lines_exist')
    expect(again.body.details.count).toBe(3)

    const replaced = await h.importSrt(project.id, sampleSrt.replace('第一句', '换掉的第一句'), true)
    expect(replaced.status).toBe(200)
    const lines = await h.lines(project.id)
    expect(lines.items[0]!.text).toBe('换掉的第一句')
    expect(lines.items.every((line) => line.state === 'pending')).toBe(true)
    expect(existsSync(join(h.dataDir, 'dubbings', String(project.id), 'lines'))).toBe(false)
  })

  it('解析失败带行号；没有台词来源时明确报错', async () => {
    const project = await h.createProject({ characterId: character.id })
    const bad = await h.importSrt(project.id, '1\n00:00:01,000 --> 00:00:02,000\n一句\n\n2\n没有时间轴\n')
    expect(bad.status).toBe(422)
    expect(bad.body.code).toBe('srt_parse_failed')
    expect(bad.body.details.line).toBe(6)

    expect((await h.setPlugin('subtitle-srt', false)).status).toBe(200)
    // 只剩拆文稿和从音轨识别的来源，没有可以导入字幕文件的了。
    const remaining = (await h.request('/api/dubbings/line-sources')).body as Array<{ id: string; input: string }>
    expect(remaining.map((source) => [source.id, source.input])).toEqual([['script', 'text'], ['asr', 'audio']])
    const blocked = await h.importSrt(project.id, sampleSrt)
    expect(blocked.status).toBe(422)
    expect(blocked.body.code).toBe('dubbing_line_source_unknown')
    expect((await h.setPlugin('subtitle-srt', true)).status).toBe(200)
  })
})

describe('台词表', () => {
  it('改开始时间时结束时间跟着平移；不合法的时间返回 422', async () => {
    const project = await projectWith()
    const [first] = (await h.lines(project.id)).items
    const moved = await h.patchLine(project.id, first!.id, { start: 0.5 })
    expect(moved.status).toBe(200)
    expect(moved.body.taskId).toBeNull()
    expect(moved.body.line).toMatchObject({ start: 0.5, end: 1.5 })
    expect(moved.body.line.state).toBe('pending')

    const bad = await h.patchLine(project.id, first!.id, { start: 5, end: 4 })
    expect(bad.status).toBe(422)
    expect(bad.body.code).toBe('invalid_parameter')
  })

  it('换成静音、换模型和参考音频，以及不认识的声音来源', async () => {
    const project = await projectWith()
    const [first] = (await h.lines(project.id)).items
    const silent = await h.patchLine(project.id, first!.id, { voice: 'silent' })
    expect(silent.status).toBe(200)
    expect(silent.body.line.state).toBe('silent')

    const unknown = await h.patchLine(project.id, first!.id, { voice: 'rvc' })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('dubbing_voice_source_unknown')

    const own = await h.patchLine(project.id, first!.id, { voice: null, modelId: model.id, referenceId: reference.id })
    expect(own.body.line).toMatchObject({ voice: null, modelId: model.id, referenceId: reference.id })
  })

  it('重叠由后端算好：结束时间盖到下一句就标出来', async () => {
    const project = await projectWith(`1
00:00:00,000 --> 00:00:03,000
第一句

2
00:00:01,500 --> 00:00:04,000
第二句
`)
    expect(project.overlapCount).toBe(1)
    expect(project.timeline[0]!.overlap).toBe(true)
    expect(project.timeline[1]!.overlap).toBe(false)
  })

  it('台词分页，几百句不会一次全返回', async () => {
    const many = Array.from({ length: 60 }, (_, index) => {
      const start = index * 2
      const stamp = (value: number) => {
        const hours = Math.floor(value / 3600)
        const minutes = Math.floor((value % 3600) / 60)
        const seconds = value % 60
        return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},000`
      }
      return `${index + 1}\n${stamp(start)} --> ${stamp(start + 1)}\n第 ${index + 1} 句\n`
    }).join('\n')
    const project = await h.createProject({ characterId: character.id })
    await h.importSrt(project.id, many)
    const page = await h.request(`/api/dubbings/${project.id}/lines?page=2&size=25`)
    expect(page.status).toBe(200)
    expect(page.body.total).toBe(60)
    expect(page.body.items).toHaveLength(25)
    expect(page.body.items[0].index).toBe(25)
  })
})
