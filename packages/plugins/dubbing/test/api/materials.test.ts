// 新建配音按手里的材料开始，对着 docs/api.md 第 10 节开头和 9.1 节：
// 四种材料各自的台词来源、默认出声方式、能导出什么；默认模型取角色的默认；换角色；关掉插件后这一项消失。
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installFake as installFakeAsr } from '@cyrano/plugin-asr/testing'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'
import type { DubbingDetail, RvcModel } from '@cyrano/shared'
import { makeVideo, sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }

beforeAll(async () => {
  h = await startHarness()
  installFakeRvc(h.root)
  installFakeAsr(h.root)
  character = await h.character()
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

const created = (reply: { status: number; body: any }) => {
  expect(reply.status, JSON.stringify(reply.body)).toBe(201)
  return reply.body as DubbingDetail
}

describe('材料清单', () => {
  it('四种材料，各带界面用的标题和说明、默认出声方式和能导出的文件', async () => {
    const reply = await h.request('/api/dubbings/materials')
    expect(reply.status).toBe(200)
    const items = reply.body as Array<Record<string, any>>
    expect(items.map((item) => item.material)).toEqual(['video-voice', 'video-subtitle', 'audio', 'script'])
    expect(items.map((item) => item.title)).toEqual(['视频，里面有我念的台词', '视频 + 字幕', '一段我念的音频', '一篇文稿'])
    expect(items.map((item) => item.defaultVoice)).toEqual(['convert', 'tts', 'convert', 'tts'])
    expect(items.map((item) => item.hasVideo)).toEqual([true, true, false, false])
    expect(items.map((item) => item.exportKinds)).toEqual([
      ['video', 'audio', 'subtitle'],
      ['video', 'audio', 'subtitle'],
      ['audio', 'subtitle'],
      ['audio', 'subtitle'],
    ])
    expect(items.every((item) => item.available === true && item.unavailableReason === null)).toBe(true)
    expect(items.every((item) => typeof item.description === 'string' && item.description.length > 0)).toBe(true)
  })

  it('关掉对应的插件，这一项变成不可用并写明原因，新建返回明确的错误；开回来恢复', async () => {
    expect((await h.setPlugin('dubbing-script', false)).status).toBe(200)
    const off = (await h.request('/api/dubbings/materials')).body as Array<Record<string, any>>
    expect(off.find((item) => item.material === 'script')).toMatchObject({ available: false })
    expect(off.find((item) => item.material === 'script')!.unavailableReason).toContain('文稿')
    expect(off.filter((item) => item.material !== 'script').every((item) => item.available)).toBe(true)
    const reply = await h.createMaterial({ material: 'script', characterId: character.id, text: '你好。' })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('dubbing_line_source_unknown')
    expect((await h.setPlugin('dubbing-script', true)).status).toBe(200)

    // 关掉变声来源：默认变声的两种材料没法用，字幕和文稿不受影响。
    expect((await h.setPlugin('dubbing-rvc', false)).status).toBe(200)
    const noConvert = (await h.request('/api/dubbings/materials')).body as Array<Record<string, any>>
    expect(noConvert.map((item) => [item.material, item.available])).toEqual([
      ['video-voice', false],
      ['video-subtitle', true],
      ['audio', false],
      ['script', true],
    ])
    expect((await h.setPlugin('dubbing-rvc', true)).status).toBe(200)

    expect((await h.setPlugin('subtitle-srt', false)).status).toBe(200)
    expect(
      ((await h.request('/api/dubbings/materials')).body as Array<Record<string, any>>).find((item) => item.material === 'video-subtitle'),
    ).toMatchObject({ available: false })
    expect((await h.setPlugin('subtitle-srt', true)).status).toBe(200)
  })

  it('带 characterId 时按这个角色算：没有变声模型，变声的两种材料用不了；没有 TTS 模型和参考音频，TTS 的两种也用不了', async () => {
    const person = await h.send('POST', '/api/characters', { name: '新角色', language: 'zh' })
    expect(person.status).toBe(201)
    const id = person.body.id as number
    const list = async () => (await h.request(`/api/dubbings/materials?characterId=${id}`)).body as Array<Record<string, any>>
    let items = await list()
    expect(items.every((item) => !item.available)).toBe(true)
    expect(items.find((item) => item.material === 'video-voice')!.unavailableReason).toContain('变声模型')
    expect(items.find((item) => item.material === 'video-subtitle')!.unavailableReason).toContain('TTS 模型')

    await importRvcModel(id, '变声模型')
    items = await list()
    expect(items.map((item) => [item.material, item.available])).toEqual([
      ['video-voice', true],
      ['video-subtitle', false],
      ['audio', true],
      ['script', false],
    ])

    await h.model(id, 'TTS 模型')
    await h.reference(id)
    items = await list()
    expect(items.every((item) => item.available)).toBe(true)

    // 不带角色时和以前一样：只看插件在不在。
    expect(((await h.request('/api/dubbings/materials')).body as Array<Record<string, any>>).every((item) => item.available)).toBe(true)
  })

  it('characterId 不是正整数返回 400', async () => {
    const reply = await h.request('/api/dubbings/materials?characterId=0')
    expect(reply.status).toBe(400)
    expect(reply.body.code).toBe('invalid_request')
  })
})

describe('视频加字幕', () => {
  it('默认 TTS，不能选变声；能导出成片、音轨、字幕；带字幕文件一次建好', async () => {
    const project = created(
      await h.createMaterial({
        material: 'video-subtitle',
        characterId: character.id,
        files: { file: h.video, subtitle: h.srtFile(sampleSrt) },
      }),
    )
    expect(project).toMatchObject({
      material: 'video-subtitle',
      kind: 'subtitle',
      hasVideo: true,
      defaultVoice: 'tts',
      defaultVoiceLabel: 'TTS',
      exportKinds: ['video', 'audio', 'subtitle'],
      lineCount: 3,
      language: 'zh',
    })
    expect(project.voiceCategories).toEqual([
      { category: 'tts', label: 'TTS' },
      { category: 'silent', label: '静音' },
    ])
    const lines = (await h.lines(project.id)).items
    expect(lines.map((line) => line.text)).toEqual(['第一句', '第二句', '第三句'])
  })

  it('台词语言可以改：中文字幕配日语角色时选中文，工程就按中文念', async () => {
    const person = await h.send('POST', '/api/characters', { name: '日语角色', language: 'ja' })
    expect(person.status).toBe(201)
    const project = created(
      await h.createMaterial({
        material: 'video-subtitle',
        characterId: person.body.id,
        language: 'zh',
        files: { file: h.video, subtitle: h.srtFile(sampleSrt) },
      }),
    )
    expect(project.language).toBe('zh')
  })

  it('字幕解析失败：整个新建作废，什么都不留', async () => {
    const before = ((await h.request('/api/dubbings')).body as unknown[]).length
    const reply = await h.createMaterial({
      material: 'video-subtitle',
      characterId: character.id,
      files: { file: h.video, subtitle: h.textFile('坏的.srt', '不是字幕') },
    })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('srt_parse_failed')
    expect(((await h.request('/api/dubbings')).body as unknown[]).length).toBe(before)
  })

  it('不给 material，按旧的 kind 算；两个给了又不一致，422', async () => {
    const legacy = await h.createProject({ characterId: character.id, kind: 'voice' })
    expect(legacy).toMatchObject({ material: 'video-voice', kind: 'voice' })
    const plain = await h.createProject({ characterId: character.id })
    expect(plain).toMatchObject({ material: 'video-subtitle', kind: 'subtitle' })

    const clash = await h.form(
      '/api/dubbings',
      { title: '冲突', characterId: String(character.id), material: 'audio', kind: 'subtitle' },
      { file: h.audio },
    )
    expect(clash.status).toBe(422)
    expect(clash.body.code).toBe('invalid_parameter')
    const unknown = await h.createMaterial({ material: 'poster', characterId: character.id, files: { file: h.video } })
    expect(unknown.status).toBe(422)
    expect(unknown.body.code).toBe('dubbing_material_unsupported')
    expect(unknown.body.details.allowed).toEqual(['video-voice', 'video-subtitle', 'audio', 'script'])
  })
})

describe('视频，里面有我念的台词', () => {
  it('默认变声，能选变声、TTS、静音；能导出三样', async () => {
    const project = created(await h.createMaterial({ material: 'video-voice', characterId: character.id, files: { file: h.video } }))
    expect(project).toMatchObject({ material: 'video-voice', kind: 'voice', hasVideo: true, defaultVoice: 'convert', defaultVoiceLabel: '变声' })
    expect(project.voiceCategories.map((item) => item.category)).toEqual(['convert', 'tts', 'silent'])
    expect(project.exportKinds).toEqual(['video', 'audio', 'subtitle'])
  })

  it('视频没有音轨建不了；给的是纯音频也建不了', async () => {
    const silent = makeVideo(join(h.root, 'fixtures', '没声音.mp4'), 3, false)
    const noTrack = await h.createMaterial({ material: 'video-voice', characterId: character.id, files: { file: silent } })
    expect(noTrack.status).toBe(422)
    expect(noTrack.body.code).toBe('dubbing_video_invalid')
    const audioOnly = await h.createMaterial({ material: 'video-voice', characterId: character.id, files: { file: h.audio } })
    expect(audioOnly.status).toBe(422)
    expect(audioOnly.body.code).toBe('dubbing_video_invalid')
  })
})

describe('一段我念的音频', () => {
  it('没有画面；按变声配音做；识别出台词；能取回原音频；导出音频和字幕', async () => {
    const project = created(await h.createMaterial({ material: 'audio', characterId: character.id, files: { file: h.audio } }))
    expect(project).toMatchObject({
      material: 'audio',
      kind: 'voice',
      hasVideo: false,
      defaultVoice: 'convert',
      exportKinds: ['audio', 'subtitle'],
      videoName: '我的录音.wav',
    })
    expect(project.duration).toBeCloseTo(12, 0)
    expect(project.voiceCategories.map((item) => item.category)).toEqual(['convert', 'tts', 'silent'])

    const material = await h.request(`/api/dubbings/${project.id}/material`)
    expect(material.status).toBe(200)
    expect(material.type).toContain('audio')
    const legacy = await h.request(`/api/dubbings/${project.id}/video`)
    expect(legacy.status).toBe(200)

    const recognize = await h.send('POST', `/api/dubbings/${project.id}/recognize`, {})
    expect(recognize.status, JSON.stringify(recognize.body)).toBe(202)
    expect((await h.waitTask(recognize.body.taskId)).status).toBe('succeeded')
    expect((await h.project(project.id)).lineCount).toBe(3)
  })

  it('选的是没有声音的视频，422', async () => {
    const silent = makeVideo(join(h.root, 'fixtures', '没声音2.mp4'), 3, false)
    const reply = await h.createMaterial({ material: 'audio', characterId: character.id, files: { file: silent } })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('dubbing_video_invalid')
  })
})

describe('一篇文稿', () => {
  it('按句拆成台词表；默认 TTS；没有材料文件；时间按估的依次排，句间留 0.3 秒', async () => {
    const project = created(
      await h.createMaterial({
        material: 'script',
        title: '朗读稿',
        characterId: character.id,
        text: '清晨的雨还没有停。\n\n她撑着一把旧伞，慢慢走过石桥！\n还亮着',
      }),
    )
    expect(project).toMatchObject({
      material: 'script',
      kind: 'subtitle',
      hasVideo: false,
      defaultVoice: 'tts',
      exportKinds: ['audio', 'subtitle'],
      lineCount: 3,
      language: 'zh',
    })
    expect(project.voiceCategories.map((item) => item.category)).toEqual(['tts', 'silent'])
    expect(project.stats.charCount).toBeGreaterThan(20)

    const lines = (await h.lines(project.id)).items
    expect(lines.map((line) => line.text)).toEqual(['清晨的雨还没有停。', '她撑着一把旧伞，慢慢走过石桥！', '还亮着'])
    expect(lines[0]).toMatchObject({ start: 0, estimated: true })
    expect(lines[1]!.start).toBeCloseTo(lines[0]!.end + 0.3, 3)
    expect(lines[2]!.start).toBeCloseTo(lines[1]!.end + 0.3, 3)
    expect(project.duration).toBeCloseTo(lines[2]!.end, 3)

    expect((await h.request(`/api/dubbings/${project.id}/material`)).status).toBe(404)
  })

  it('也可以上传 .txt；语言新建时选，不选取角色的', async () => {
    const japanese = created(
      await h.createMaterial({
        material: 'script',
        characterId: character.id,
        language: 'ja',
        files: { file: h.textFile('稿.txt', 'こんにちは。\nさようなら。') },
      }),
    )
    expect(japanese).toMatchObject({ language: 'ja', lineCount: 2 })
    const japaneseCharacter = (await h.send('POST', '/api/characters', { name: '日语角色', language: 'ja' })).body as { id: number }
    const byCharacter = created(await h.createMaterial({ material: 'script', characterId: japaneseCharacter.id, text: 'はい。' }))
    expect(byCharacter.language).toBe('ja')
  })

  it('没给文稿 400；文稿里拆不出一句 422；语言不认识 422', async () => {
    const none = await h.createMaterial({ material: 'script', characterId: character.id })
    expect(none.status).toBe(400)
    const empty = await h.createMaterial({ material: 'script', characterId: character.id, text: '  \n……\n  ' })
    expect(empty.status).toBe(422)
    expect(empty.body.code).toBe('dubbing_script_empty')
    const badLanguage = await h.createMaterial({ material: 'script', characterId: character.id, text: '你好。', language: 'fr' })
    expect(badLanguage.status).toBe(422)
    expect(badLanguage.body.code).toBe('invalid_parameter')
  })

  it('文稿里每句的位置由后端排，不能改开始和结束时间；换文稿后重新排', async () => {
    const project = created(await h.createMaterial({ material: 'script', characterId: character.id, text: '甲甲甲。乙乙乙。' }))
    const line = (await h.lines(project.id)).items[0]!
    const moved = await h.patchLine(project.id, line.id, { start: 5 })
    expect(moved.status).toBe(422)
    expect(moved.body.code).toBe('invalid_parameter')
    const ended = await h.patchLine(project.id, line.id, { end: 9 })
    expect(ended.status).toBe(422)

    const file = h.textFile('换的稿.txt', '丙。丁。戊。')
    const replaced = await h.form(`/api/dubbings/${project.id}/import`, { replace: 'true' }, { file })
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200)
    expect(replaced.body.imported).toBe(3)
    const lines = (await h.lines(project.id)).items
    expect(lines.map((item) => item.text)).toEqual(['丙。', '丁。', '戊。'])
    expect(lines[0]!.start).toBe(0)
    expect(lines[1]!.start).toBeCloseTo(lines[0]!.end + 0.3, 3)
    const again = await h.form(`/api/dubbings/${project.id}/import`, {}, { file })
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('dubbing_lines_exist')
  })
})

describe('默认模型取角色的默认，换角色时跟着换', () => {
  it('新建时：模型用角色的默认，没有默认用最新的；参考音频用最新的；变声模型同理', async () => {
    const owner = await h.character('有模型的')
    const first = await h.model(owner.id, '第一个')
    const second = await h.model(owner.id, '第二个')
    await h.reference(owner.id, '旧参考')
    const newestReference = await h.reference(owner.id, '新参考')
    const rvcFirst = await importRvcModel(owner.id, '变声一')
    const rvcSecond = await importRvcModel(owner.id, '变声二')

    // 第一个模型自动是默认；这时最新的是第二个，默认仍是第一个。
    const withDefault = created(await h.createMaterial({ material: 'video-voice', characterId: owner.id, files: { file: h.video } }))
    expect(withDefault).toMatchObject({
      modelId: first.id,
      referenceId: newestReference.id,
      conversionModelId: rvcFirst.id,
    })

    // 把默认取消后，退到最新的。
    expect((await h.send('PATCH', `/api/gsv/models/${first.id}`, { isDefault: false })).status).toBe(200)
    expect((await h.send('PATCH', `/api/rvc/models/${rvcFirst.id}`, { isDefault: false })).status).toBe(200)
    const newest = created(await h.createMaterial({ material: 'video-voice', characterId: owner.id, files: { file: h.video } }))
    expect(newest).toMatchObject({ modelId: second.id, conversionModelId: rvcSecond.id })

    // 字幕配音没有变声设置。
    const subtitle = created(await h.createMaterial({ material: 'video-subtitle', characterId: owner.id, files: { file: h.video } }))
    expect(subtitle).toMatchObject({ modelId: second.id, conversionModelId: null })
    // 没有模型的角色留空。
    const bare = created(await h.createMaterial({ material: 'script', characterId: character.id, text: '你好。' }))
    expect(bare).toMatchObject({ modelId: null, referenceId: null, conversionModelId: null })
  })

  it('换角色：默认模型和参考音频换成新角色的，各句自己选的清空；角色不存在 404', async () => {
    const a = await h.character('甲角色')
    const b = await h.character('乙角色')
    const aModel = await h.model(a.id, '甲模型')
    const aReference = await h.reference(a.id)
    const bModel = await h.model(b.id, '乙模型')
    const bReference = await h.reference(b.id)

    const project = created(await h.createMaterial({ material: 'video-subtitle', characterId: a.id, files: { file: h.video } }))
    expect(project).toMatchObject({ modelId: aModel.id, referenceId: aReference.id })
    await h.importSrt(project.id, sampleSrt)
    const [line] = (await h.lines(project.id)).items
    await h.patchLine(project.id, line!.id, { modelId: aModel.id, referenceId: aReference.id })

    const switched = await h.send('PATCH', `/api/dubbings/${project.id}`, { characterId: b.id })
    expect(switched.status, JSON.stringify(switched.body)).toBe(200)
    expect(switched.body).toMatchObject({ characterId: b.id, modelId: bModel.id, referenceId: bReference.id })
    const after = await h.line(project.id, line!.id)
    expect(after).toMatchObject({ modelId: null, referenceId: null, effectiveModelId: bModel.id, effectiveReferenceId: bReference.id })

    const missing = await h.send('PATCH', `/api/dubbings/${project.id}`, { characterId: 99999 })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('character_not_found')
  })
})
