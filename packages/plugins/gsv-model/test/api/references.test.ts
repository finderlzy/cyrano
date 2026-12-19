// 对着 docs/api.md 6.2：参考音频的登记（上传、从切片）、修改、删除、试听，以及登记时的各项检查。
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeWav, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number; language: string }
beforeEach(async () => {
  h = await startHarness()
  character = (await h.send('POST', '/api/characters', { name: '小明', language: 'ja' })).body
})
afterEach(async () => {
  await h.close()
})

const upload = (fields: Record<string, string | Buffer | undefined>, id = character.id) =>
  h.form('POST', '/api/gsv/references', { characterId: String(id), ...fields })

const good = { file: makeWav(5), text: '今日はいい天気ですね。' }

describe('POST /api/gsv/references：上传', () => {
  it('201：带时长、参考文本、语言；语言默认取角色的', async () => {
    const reply = await upload({ ...good })
    expect(reply.status).toBe(201)
    expect(reply.body).toEqual({
      id: expect.any(Number),
      characterId: character.id,
      text: '今日はいい天気ですね。',
      language: 'ja',
      duration: 5,
      note: '参考 1',
      source: 'upload',
      sliceId: null,
      createdAt: expect.any(String),
    })
  })

  it('可以指定语言和备注', async () => {
    const reply = await upload({ ...good, language: 'zh', note: '平静' })
    expect(reply.body).toMatchObject({ language: 'zh', note: '平静' })
  })

  it('备注为空时自动叫“参考 N”：取现有“参考 数字”里最大的加一', async () => {
    expect((await upload({ ...good })).body.note).toBe('参考 1')
    expect((await upload({ ...good, note: '  ' })).body.note).toBe('参考 2')
    expect((await upload({ ...good, note: '自定义' })).body.note).toBe('自定义')
    expect((await upload({ ...good })).body.note).toBe('参考 3')
    // 只认完整的“参考 数字”，别的备注不影响计数。
    expect((await upload({ ...good, note: '参考 9 的补充' })).body.note).toBe('参考 9 的补充')
    expect((await upload({ ...good })).body.note).toBe('参考 4')
    // 序号按角色分别算。
    const other = (await h.send('POST', '/api/characters', { name: '别人', language: 'zh' })).body
    expect((await upload({ ...good }, other.id)).body.note).toBe('参考 1')
  })

  it('不把文件路径透给前端', async () => {
    const reply = await upload({ ...good })
    expect(JSON.stringify(reply.body)).not.toContain(h.root)
    expect(reply.body).not.toHaveProperty('path')
  })

  it('时长含两端：恰好 3 秒、恰好 10 秒都收', async () => {
    expect((await upload({ file: makeWav(3), text: '三秒' })).status).toBe(201)
    expect((await upload({ file: makeWav(10), text: '十秒' })).status).toBe(201)
  })

  it('时长不在 3 到 10 秒之间：422，错误码和文案对得上文档示例', async () => {
    const long = await upload({ file: makeWav(12.4), text: '太长' })
    expect(long.status).toBe(422)
    expect(long.body).toEqual({
      code: 'reference_duration_out_of_range',
      message: '参考音频时长需在 3 到 10 秒之间，当前为 12.4 秒',
      details: { duration: 12.4, min: 3, max: 10 },
    })
    const short = await upload({ file: makeWav(2.99), text: '太短' })
    expect(short.status).toBe(422)
    expect(short.body.code).toBe('reference_duration_out_of_range')
    expect((await upload({ file: makeWav(10.01), text: '略长' })).status).toBe(422)
  })

  it('被拒绝的上传不留下记录，也不留下文件', async () => {
    await upload({ file: makeWav(12), text: '太长' })
    await upload({ file: makeWav(5), text: '' })
    expect((await h.request(`/api/gsv/references?characterId=${character.id}`)).body).toEqual([])
    const dir = join(h.dataDir, 'gsv', String(character.id), 'references')
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([])
  })

  it.each([
    ['没写', undefined],
    ['空字符串', ''],
    ['只有空白', '  \n '],
  ])('参考文本%s：422，不等推理时才报错', async (_label, text) => {
    const reply = await upload({ file: makeWav(5), text })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('reference_text_empty')
  })

  it('文件内容读不出音频：422 invalid_audio', async () => {
    const broken = makeWav(5)
    broken.write('junk', 12)
    const reply = await upload({ file: broken, text: '你好' })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('invalid_audio')
  })

  it('语言不合法 422；没有文件 400；角色不存在 404', async () => {
    const lang = await upload({ ...good, language: 'auto' })
    expect(lang.status).toBe(422)
    expect(lang.body.code).toBe('invalid_language')
    const noFile = await upload({ text: '你好' })
    expect(noFile.status).toBe(400)
    expect(noFile.body.code).toBe('invalid_request')
    const missing = await upload({ ...good }, 999)
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('character_not_found')
  })

  it('既不是表单也不是 JSON：400', async () => {
    const reply = await h.request(`/api/gsv/references?characterId=${character.id}`, {
      method: 'POST',
      body: 'hello',
      headers: { 'content-type': 'text/plain' },
    })
    expect(reply.status).toBe(400)
  })
})

describe('POST /api/gsv/references：从切片登记', () => {
  const sliceFile = () => {
    const file = join(h.root, 'slice-7.wav')
    writeFileSync(file, makeWav(6))
    return file
  }

  it('数据集插件没开（没人提供切片）：409 plugin_disabled 指向 dataset', async () => {
    // 不登记切片来源的宿主：关掉探针，它登记的来源随之撤销。
    await h.send('PATCH', '/api/plugins/character-probe', { enabled: false })
    const reply = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 7 })
    expect(reply.status).toBe(409)
    expect(reply.body).toMatchObject({ code: 'plugin_disabled', details: { plugin: 'dataset' } })
  })

  it('切片编号对得上：复制音频，文本和语言取自切片，来源记为 slice', async () => {
    h.probe.slices.set(7, { file: sliceFile(), text: '切片里的台词', language: 'zh' })
    const reply = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 7, note: '从切片来' })
    expect(reply.status).toBe(201)
    expect(reply.body).toMatchObject({
      characterId: character.id,
      text: '切片里的台词',
      language: 'zh',
      duration: 6,
      note: '从切片来',
      source: 'slice',
      sliceId: 7,
    })
  })

  it('可以改写文本；没给语言时取角色的；没给备注时自动叫“参考 N”', async () => {
    h.probe.slices.set(7, { file: sliceFile(), text: '识别出来的' })
    const reply = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 7, text: '改过的' })
    expect(reply.body).toMatchObject({ text: '改过的', language: 'ja', note: '参考 1' })
  })

  it('复制之后与数据集互不影响：原文件没了也能试听', async () => {
    const file = sliceFile()
    h.probe.slices.set(7, { file, text: '切片里的台词' })
    const reference = (await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 7 })).body
    const { rm } = await import('node:fs/promises')
    await rm(file)
    const audio = await h.request(`/api/gsv/references/${reference.id}/audio`)
    expect(audio.status).toBe(200)
    expect(audio.body).toEqual(makeWav(6))
    expect(existsSync(file)).toBe(false)
  })

  it('切片不存在：404 slice_not_found；数据集拒绝的原样透出（例如还没校对 409）', async () => {
    const missing = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 8 })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('slice_not_found')
    const refused = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 999 })
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('dataset_not_reviewed')
  })

  it('切片的音频同样要过 3 到 10 秒和文本检查', async () => {
    const file = join(h.root, 'long.wav')
    writeFileSync(file, makeWav(11))
    h.probe.slices.set(7, { file, text: '好长' })
    const long = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 7 })
    expect(long.status).toBe(422)
    expect(long.body.code).toBe('reference_duration_out_of_range')
    h.probe.slices.set(8, { file: sliceFile(), text: '  ' })
    const empty = await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 8 })
    expect(empty.status).toBe(422)
    expect(empty.body.code).toBe('reference_text_empty')
    // 数据集的文件不被动过。
    expect(existsSync(file)).toBe(true)
  })

  it('sliceId 不是正整数 400；同时给文件和切片 400', async () => {
    expect((await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 'x' })).status).toBe(400)
    expect((await h.send('POST', '/api/gsv/references', { characterId: character.id, sliceId: 0 })).status).toBe(400)
    expect((await h.send('POST', '/api/gsv/references', { characterId: character.id,})).status).toBe(400)
    expect((await upload({ ...good, sliceId: '7' })).status).toBe(400)
  })
})

describe('GET /api/gsv/references', () => {
  it('只列该角色的，全部返回；角色不存在 404', async () => {
    const other = (await h.send('POST', '/api/characters', { name: '别人', language: 'zh' })).body
    const a = (await upload({ ...good })).body
    const b = (await upload({ ...good, text: '第二条' })).body
    await upload({ ...good }, other.id)
    const reply = await h.request(`/api/gsv/references?characterId=${character.id}`)
    expect(reply.status).toBe(200)
    expect(reply.body.map((item: { id: number }) => item.id)).toEqual([a.id, b.id])
    expect((await h.request('/api/gsv/references?characterId=999')).status).toBe(404)
  })
})

describe('PATCH /api/gsv/references/{id}', () => {
  it('改参考文本、语言、备注；时长和来源不变', async () => {
    const reference = (await upload({ ...good })).body
    const reply = await h.send('PATCH', `/api/gsv/references/${reference.id}`, { text: '改后的文本', language: 'zh', note: '新备注' })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ ...reference, text: '改后的文本', language: 'zh', note: '新备注' })
  })

  it('文本改成空 422（与登记时同一条规则）；语言不合法 422；类型不对 400；不存在 404', async () => {
    const reference = (await upload({ ...good })).body
    const empty = await h.send('PATCH', `/api/gsv/references/${reference.id}`, { text: '  ' })
    expect(empty.status).toBe(422)
    expect(empty.body.code).toBe('reference_text_empty')
    expect((await h.send('PATCH', `/api/gsv/references/${reference.id}`, { language: 'fr' })).status).toBe(422)
    expect((await h.send('PATCH', `/api/gsv/references/${reference.id}`, { text: 5 })).status).toBe(400)
    const missing = await h.send('PATCH', '/api/gsv/references/999', { note: 'x' })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('reference_not_found')
    expect((await h.request(`/api/gsv/references?characterId=${character.id}`)).body[0]).toEqual(reference)
  })
})

describe('GET /api/gsv/references/{id}/audio', () => {
  it('返回音频流，内容就是登记时的音频', async () => {
    const reference = (await upload({ ...good })).body
    const reply = await h.request(`/api/gsv/references/${reference.id}/audio`)
    expect(reply.status).toBe(200)
    expect(reply.type).toContain('audio/wav')
    expect(reply.body).toEqual(makeWav(5))
  })

  it('不存在 404；记录还在但文件丢了 404 reference_file_missing', async () => {
    expect((await h.request('/api/gsv/references/999/audio')).status).toBe(404)
    const reference = (await upload({ ...good })).body
    const dir = join(h.dataDir, 'gsv', String(character.id), 'references')
    const { rm } = await import('node:fs/promises')
    for (const file of readdirSync(dir)) await rm(join(dir, file))
    const reply = await h.request(`/api/gsv/references/${reference.id}/audio`)
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('reference_file_missing')
  })
})

describe('DELETE /api/gsv/references/{id}', () => {
  it('204：记录和音频文件一起没了', async () => {
    const reference = (await upload({ ...good })).body
    const dir = join(h.dataDir, 'gsv', String(character.id), 'references')
    expect(readdirSync(dir)).toHaveLength(1)
    const reply = await h.send('DELETE', `/api/gsv/references/${reference.id}`)
    expect(reply.status).toBe(204)
    expect(readdirSync(dir)).toEqual([])
    expect((await h.request(`/api/gsv/references/${reference.id}/audio`)).status).toBe(404)
    expect((await h.request(`/api/gsv/references?characterId=${character.id}`)).body).toEqual([])
    const again = await h.send('DELETE', `/api/gsv/references/${reference.id}`)
    expect(again.status).toBe(404)
    expect(again.body.code).toBe('reference_not_found')
  })

  it('删掉的正是“上次使用”的那条：上次选择里的参考音频回到 null', async () => {
    const reference = (await upload({ ...good })).body
    await h.send('POST', '/api/character-probe/last', { characterId: character.id, referenceId: reference.id })
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body.referenceId).toBe(reference.id)
    await h.send('DELETE', `/api/gsv/references/${reference.id}`)
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body.referenceId).toBeNull()
  })

  it('有人占用（例如任务队列）：409，记录和文件都还在', async () => {
    const reference = (await upload({ ...good })).body
    h.probe.blocked.add(`reference:${reference.id}`)
    const reply = await h.send('DELETE', `/api/gsv/references/${reference.id}`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('resource_in_use')
    expect((await h.request(`/api/gsv/references/${reference.id}/audio`)).body).toEqual(makeWav(5))
  })
})
