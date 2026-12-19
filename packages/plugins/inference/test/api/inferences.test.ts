// 推理接口，对着 docs/api.md 第 7 节写：发起、记录、列表、音频、删除，以及与任务、角色、GSV 的衔接。
// GSV 是替身：合成出的“音频”里写着当时装着哪对权重、发给 GSV 的请求，测试据此检查后端传了什么。
import { existsSync, rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isTransferredCopy } from '@cyrano/plugin-gsv/testing'
import { prepare, startHarness, type Harness } from './helpers'

let h: Harness
beforeEach(async () => {
  h = await startHarness()
})
afterEach(async () => {
  await h.close()
})

describe('POST /api/gsv/inferences 发起合成', () => {
  it('202，返回带 taskId 的推理记录；任务成功后能取到音频，参考文本和语言取登记时的那份', async () => {
    const { character, reference, model } = await prepare(h)
    const reply = await h.send('POST', '/api/gsv/inferences', {
      characterId: character.id,
      modelId: model.id,
      referenceId: reference.id,
      text: '今天天气不错。',
    })
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({
      characterId: character.id,
      modelId: model.id,
      referenceId: reference.id,
      text: '今天天气不错。',
      language: 'zh',
      params: {},
    })
    expect(reply.body.taskId).toBeGreaterThan(0)
    expect(['queued', 'running']).toContain(reply.body.status)

    const task = await h.waitTask(reply.body.taskId)
    expect(task).toMatchObject({ type: 'inference', status: 'succeeded', target: { type: 'inference', id: reply.body.id }, belongsTo: { type: 'character', id: reply.body.characterId } })
    expect((await h.request(`/api/gsv/inferences/${reply.body.id}`)).body.status).toBe('succeeded')

    const audio = await h.request(`/api/gsv/inferences/${reply.body.id}/audio`)
    expect(audio.status).toBe(200)
    expect(audio.type).toContain('audio/wav')
    const fake = await h.audio(reply.body.id)
    expect(fake.request).toMatchObject({
      text: '今天天气不错。',
      text_lang: 'zh',
      prompt_text: '参考文本',
      prompt_lang: 'zh',
    })
    // 参考音频用的是角色插件存下的那份文件，传到计算容器那一侧再交给 GSV。
    const stored = h.host.ctx.get('gsvModel')!.getReference(reference.id)!
    expect(isTransferredCopy(String(fake.request.ref_audio_path), stored.path, h.dataDir)).toBe(true)
    const files = h.host.ctx.get('gsvModel')!.getModel(model.id)!
    expect(isTransferredCopy(fake.gpt, files.gptPath, h.dataDir)).toBe(true)
    expect(isTransferredCopy(fake.sovits, files.sovitsPath, h.dataDir)).toBe(true)
  })

  it('合成语言按文本自动判断，传了 language 也不再使用；参考语言始终是登记时的', async () => {
    const character = await h.character('日语角色', 'ja')
    const reference = await h.reference(character.id, 'こんにちは', 'ja')
    const model = await h.model(character.id, 'm')
    const ids = { characterId: character.id, modelId: model.id, referenceId: reference.id }
    const japanese = await h.infer({ ...ids, text: 'テスト' })
    expect(japanese.language).toBe('ja')
    // 传了 zh 也按文本判断：没有假名就用 zh。
    const mixed = await h.infer({ ...ids, text: '混合 text', language: 'zh' })
    expect(mixed.language).toBe('zh')
    // 有假名的日英混合仍然用 ja。
    const kana = await h.infer({ ...ids, text: 'これは test です', language: 'zh' })
    expect(kana.language).toBe('ja')
    for (const [record, lang] of [[japanese, 'ja'], [mixed, 'zh'], [kana, 'ja']] as const) {
      await h.waitTask(record.taskId)
      expect((await h.audio(record.id)).request).toMatchObject({ text_lang: lang, prompt_lang: 'ja', prompt_text: 'こんにちは' })
    }
  })

  it('每次推理后，上次选择记下这次的模型和参考音频', async () => {
    const { character, reference, model } = await prepare(h)
    const reference2 = await h.reference(character.id, '第二条')
    const model2 = await h.model(character.id, 'm2')
    const first = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '一' })
    await h.waitTask(first.taskId)
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body).toEqual({
      modelId: model.id,
      referenceId: reference.id,
    })
    const second = await h.infer({ characterId: character.id, modelId: model2.id, referenceId: reference2.id, text: '二' })
    await h.waitTask(second.taskId)
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body).toEqual({
      modelId: model2.id,
      referenceId: reference2.id,
    })
  })

  it('是否启动 GSV、是否切换模型由后端判断：v2Pro 与 v2ProPlus 的模型轮流用，各自用的都是自己的权重', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const pro = await h.model(character.id, 'pro', { version: 'v2Pro' })
    const plus = await h.model(character.id, 'plus', { version: 'v2ProPlus' })
    expect([pro.version, plus.version]).toEqual(['v2Pro', 'v2ProPlus'])
    expect(h.host.ctx.get('gsv')!.status().status).toBe('stopped')
    const service = h.host.ctx.get('gsvModel')!
    for (const model of [pro, plus, pro]) {
      const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '轮流' })
      expect((await h.waitTask(record.taskId)).status).toBe('succeeded')
      const files = service.getModel(model.id)!
      const fake = await h.audio(record.id)
      expect(isTransferredCopy(fake.gpt, files.gptPath, h.dataDir)).toBe(true)
      expect(isTransferredCopy(fake.sovits, files.sovitsPath, h.dataDir)).toBe(true)
    }
    expect(h.host.ctx.get('gsv')!.status().status).toBe('running')
  })

  it('连着发起几个：排队一个个合成，各自拿到自己的结果', async () => {
    const { character, reference, model } = await prepare(h)
    const records = []
    for (const text of ['一', '二', '三']) {
      records.push(await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text }))
    }
    for (const record of records) {
      await h.waitTask(record.taskId)
      expect((await h.audio(record.id)).request.text).toBe(record.text)
    }
  })

  it('请求格式不对：400', async () => {
    const { character, reference, model } = await prepare(h)
    const ok = { characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' }
    const bad = [
      [],
      { ...ok, characterId: undefined },
      { ...ok, modelId: '1' },
      { ...ok, referenceId: 1.5 },
      { ...ok, text: undefined },
      { ...ok, text: '   ' },
      { ...ok, text: 3 },
      { ...ok, language: 1 },
      { ...ok, params: [] },
      { ...ok, params: { speed: 'fast' } },
    ]
    for (const body of bad) {
      const reply = await h.send('POST', '/api/gsv/inferences', body)
      expect(reply.status, JSON.stringify(body)).toBe(400)
    }
    const notJson = await h.request('/api/gsv/inferences', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(notJson.status).toBe(400)
    expect(notJson.body.code).toBe('invalid_json')
  })

  it('角色、模型、参考音频不存在：404，各有各的错误码', async () => {
    const { character, reference, model } = await prepare(h)
    const ok = { characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' }
    const cases = [
      [{ ...ok, characterId: 999 }, 'character_not_found'],
      [{ ...ok, modelId: 999 }, 'model_not_found'],
      [{ ...ok, referenceId: 999 }, 'reference_not_found'],
    ] as const
    for (const [body, code] of cases) {
      const reply = await h.send('POST', '/api/gsv/inferences', body)
      expect(reply.status).toBe(404)
      expect(reply.body.code).toBe(code)
    }
  })

  it('模型或参考音频不属于该角色：422 not_owned_by_character', async () => {
    const { character, reference, model } = await prepare(h)
    const other = await h.character('别人')
    const foreignReference = await h.reference(other.id)
    const foreignModel = await h.model(other.id, 'x')
    for (const body of [
      { characterId: character.id, modelId: foreignModel.id, referenceId: reference.id, text: '你好' },
      { characterId: character.id, modelId: model.id, referenceId: foreignReference.id, text: '你好' },
    ]) {
      const reply = await h.send('POST', '/api/gsv/inferences', body)
      expect(reply.status).toBe(422)
      expect(reply.body.code).toBe('not_owned_by_character')
    }
  })

  it('不认识的语言：422 invalid_language', async () => {
    const { character, reference, model } = await prepare(h)
    const reply = await h.send('POST', '/api/gsv/inferences', {
      characterId: character.id,
      modelId: model.id,
      referenceId: reference.id,
      text: '你好',
      language: 'en',
    })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('invalid_language')
  })

  it('被拦下的请求不留记录、不发起任务、不改上次选择', async () => {
    const { character, reference, model } = await prepare(h)
    await h.send('POST', '/api/gsv/inferences', { characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好', language: 'en' })
    await h.send('POST', '/api/gsv/inferences', { characterId: character.id, modelId: model.id, referenceId: 999, text: '你好' })
    expect((await h.request('/api/gsv/inferences')).body.total).toBe(0)
    expect((await h.request('/api/tasks')).body.total).toBe(0)
    expect((await h.request(`/api/gsv/last-used?characterId=${character.id}`)).body).toEqual({ modelId: null, referenceId: null })
  })

  it('参考音频的文件不在了：发起时就拦下，422 reference_file_missing，不调用 GSV', async () => {
    const { character, reference, model } = await prepare(h)
    rmSync(h.host.ctx.get('gsvModel')!.getReference(reference.id)!.path)
    const reply = await h.send('POST', '/api/gsv/inferences', {
      characterId: character.id,
      modelId: model.id,
      referenceId: reference.id,
      text: '你好',
    })
    expect(reply.status).toBe(422)
    expect(reply.body.code).toBe('reference_file_missing')
    expect(h.host.ctx.get('gsv')!.status().status).toBe('stopped')
    expect((await h.request('/api/tasks')).body.total).toBe(0)
  })

  it('参考音频的文件在排队期间没了：任务失败，错误是 reference_file_missing，不调用 GSV', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const reference2 = await h.reference(character.id, '第二条')
    // 第一个任务换模型要两秒，第二个在这期间排队。
    const slow = await h.model(character.id, 'slow', { loadMs: 2000 })
    const first = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '一' })
    const second = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference2.id, text: '二' })
    expect((await h.task(second.taskId)).status).toBe('queued')
    rmSync(h.host.ctx.get('gsvModel')!.getReference(reference2.id)!.path)
    expect((await h.waitTask(first.taskId)).status).toBe('succeeded')
    const failed = await h.waitTask(second.taskId)
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatchObject({ code: 'reference_file_missing' })
    expect((await h.request(`/api/gsv/inferences/${second.id}/audio`)).status).toBe(409)
  })

  it('GSV 合成出错：任务失败，错误是翻译过的，原文放在 details 里', async () => {
    const { character, reference, model } = await prepare(h)
    const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '这句会失败[fail]' })
    const task = await h.waitTask(record.taskId)
    expect(task.status).toBe('failed')
    expect(task.error).toMatchObject({ code: 'gsv_request_failed', message: 'GSV 推理服务返回了错误' })
    expect(task.error!.details).toHaveProperty('response')
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).body.status).toBe('failed')
  })

  it('取消运行中的推理不留音频；经任务接口重试后合成成功', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const record = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '你好' })
    await h.waitTask(record.taskId, (task) => task.status === 'running')
    expect((await h.send('POST', `/api/tasks/${record.taskId}/cancel`)).status).toBe(200)
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).body.status).toBe('cancelled')
    // 等 GSV 那边真的做完，确认被取消的合成没有把音频存下来。
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect((await h.request(`/api/gsv/inferences/${record.id}/audio`)).status).toBe(409)
    expect((await h.send('POST', `/api/tasks/${record.taskId}/retry`)).status).toBe(202)
    expect((await h.waitTask(record.taskId)).status).toBe('succeeded')
    expect((await h.audio(record.id)).request.text).toBe('你好')
  })
})

describe('GET /api/gsv/inferences 推理记录', () => {
  it('分页，按新到旧，可按角色筛选；记录保存当时用的模型、参考音频、文本和参数', async () => {
    const a = await prepare(h)
    const b = await h.character('另一个')
    const bRef = await h.reference(b.id)
    const bModel = await h.model(b.id, 'b')
    const one = await h.infer({ characterId: a.character.id, modelId: a.model.id, referenceId: a.reference.id, text: '一', params: { speed: 1.2 } })
    const two = await h.infer({ characterId: b.id, modelId: bModel.id, referenceId: bRef.id, text: '二' })
    const three = await h.infer({ characterId: a.character.id, modelId: a.model.id, referenceId: a.reference.id, text: '三' })

    const all = await h.request('/api/gsv/inferences')
    expect(all.status).toBe(200)
    expect(all.body).toMatchObject({ page: 1, size: 20, total: 3 })
    expect(all.body.items.map((item: { id: number }) => item.id)).toEqual([three.id, two.id, one.id])

    const page = await h.request('/api/gsv/inferences?page=2&size=2')
    expect(page.body).toMatchObject({ page: 2, size: 2, total: 3 })
    expect(page.body.items.map((item: { id: number }) => item.id)).toEqual([one.id])

    const mine = await h.request(`/api/gsv/inferences?characterId=${a.character.id}`)
    expect(mine.body.total).toBe(2)
    expect(mine.body.items[1]).toMatchObject({
      modelId: a.model.id,
      referenceId: a.reference.id,
      text: '一',
      params: { speed: 1.2 },
    })
    expect((await h.request('/api/gsv/inferences?characterId=999')).body).toMatchObject({ total: 0, items: [] })
  })

  it('分页参数或角色编号不合法：400', async () => {
    for (const query of ['page=0', 'size=101', 'page=x', 'characterId=abc', 'characterId=0', 'characterId=1.5']) {
      const reply = await h.request(`/api/gsv/inferences?${query}`)
      expect(reply.status, query).toBe(400)
    }
    expect((await h.request('/api/gsv/inferences?page=0')).body.code).toBe('invalid_pagination')
  })
})

describe('GET /api/gsv/inferences/{id} 单条记录', () => {
  it('成功', async () => {
    const { character, reference, model } = await prepare(h)
    const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' })
    const reply = await h.request(`/api/gsv/inferences/${record.id}`)
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ id: record.id, taskId: record.taskId, text: '你好' })
  })

  it('不存在：404 inference_not_found', async () => {
    for (const id of ['999', 'abc', '0']) {
      const reply = await h.request(`/api/gsv/inferences/${id}`)
      expect(reply.status).toBe(404)
      expect(reply.body.code).toBe('inference_not_found')
    }
  })
})

describe('GET /api/gsv/inferences/{id}/audio 合成出的音频', () => {
  it('任务还没成功：409 inference_audio_not_ready', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const record = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '你好' })
    const reply = await h.request(`/api/gsv/inferences/${record.id}/audio`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('inference_audio_not_ready')
    await h.waitTask(record.taskId)
    expect((await h.request(`/api/gsv/inferences/${record.id}/audio`)).status).toBe(200)
  })

  it('记录不存在：404 inference_not_found', async () => {
    const reply = await h.request('/api/gsv/inferences/999/audio')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('inference_not_found')
  })
})

describe('DELETE /api/gsv/inferences/{id} 删除记录及音频', () => {
  it('204，记录和音频文件都不在了', async () => {
    const { character, reference, model } = await prepare(h)
    const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' })
    await h.waitTask(record.taskId)
    const reply = await h.send('DELETE', `/api/gsv/inferences/${record.id}`)
    expect(reply.status).toBe(204)
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).status).toBe(404)
    expect((await h.request(`/api/gsv/inferences/${record.id}/audio`)).status).toBe(404)
    expect((await h.request('/api/gsv/inferences')).body.total).toBe(0)
  })

  it('不存在：404 inference_not_found', async () => {
    const reply = await h.send('DELETE', '/api/gsv/inferences/999')
    expect(reply.status).toBe(404)
    expect(reply.body.code).toBe('inference_not_found')
  })

  it('任务还在排队或运行：409 resource_in_use，details 里列出任务编号', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const record = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '你好' })
    const reply = await h.send('DELETE', `/api/gsv/inferences/${record.id}`)
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('resource_in_use')
    expect(reply.body.details.tasks).toEqual([record.taskId])
    await h.waitTask(record.taskId)
    expect((await h.send('DELETE', `/api/gsv/inferences/${record.id}`)).status).toBe(204)
  })
})

describe('与任务队列、角色的衔接', () => {
  it('推理用到的角色、模型、参考音频在任务结束前不能删', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const record = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '你好' })
    for (const path of [`/api/characters/${character.id}`, `/api/gsv/models/${slow.id}`, `/api/gsv/references/${reference.id}`]) {
      const reply = await h.send('DELETE', path)
      expect(reply.status, path).toBe(409)
      expect(reply.body.code).toBe('resource_in_use')
    }
    await h.waitTask(record.taskId)
    expect((await h.send('DELETE', `/api/gsv/references/${reference.id}`)).status).toBe(204)
  })

  it('模型、参考音频删掉后，用过它们的推理记录和音频照样留着', async () => {
    const { character, reference, model } = await prepare(h)
    const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' })
    await h.waitTask(record.taskId)
    await h.send('DELETE', `/api/gsv/models/${model.id}`)
    await h.send('DELETE', `/api/gsv/references/${reference.id}`)
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).body).toMatchObject({ modelId: model.id, referenceId: reference.id })
    expect((await h.request(`/api/gsv/inferences/${record.id}/audio`)).status).toBe(200)
  })

  it('关掉推理插件：排队和运行中的推理任务被取消，接口返回 409 plugin_disabled；开回来照常', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const running = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '一' })
    const queued = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '二' })
    expect((await h.setPlugin('inference', false)).status).toBe(200)
    expect((await h.task(running.taskId)).status).toBe('cancelled')
    expect((await h.task(queued.taskId)).status).toBe('cancelled')
    for (const [method, path] of [
      ['GET', '/api/gsv/inferences'],
      ['POST', '/api/gsv/inferences'],
      ['GET', `/api/gsv/inferences/${running.id}`],
      ['GET', '/api/gsv/inferences/params'],
    ] as const) {
      const reply = await h.send(method, path, method === 'POST' ? {} : undefined)
      expect(reply.status, path).toBe(409)
      expect(reply.body).toMatchObject({ code: 'plugin_disabled', details: { plugin: 'inference' } })
    }
    expect((await h.setPlugin('inference', true)).status).toBe(200)
    expect((await h.request('/api/gsv/inferences')).body.total).toBe(2)
    const again = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '三' })
    expect((await h.waitTask(again.taskId)).status).toBe('succeeded')
  })

  it('重启后记录还在，排队中的推理接着做', async () => {
    const character = await h.character()
    const reference = await h.reference(character.id)
    const slow = await h.model(character.id, 'slow', { loadMs: 1500 })
    const first = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '一' })
    const second = await h.infer({ characterId: character.id, modelId: slow.id, referenceId: reference.id, text: '二' })
    await h.restart()
    expect((await h.task(first.taskId)).error).toMatchObject({ code: 'interrupted' })
    expect((await h.waitTask(second.taskId)).status).toBe('succeeded')
    expect((await h.audio(second.id)).request.text).toBe('二')
  })
})

describe('环境未就绪', () => {
  it('发起和删除返回 409 environment_not_ready；查询照常', async () => {
    const other = await startHarness({ environmentNotReady: true })
    try {
      const post = await other.send('POST', '/api/gsv/inferences', { characterId: 1, modelId: 1, referenceId: 1, text: '你好' })
      expect(post.status).toBe(409)
      expect(post.body.code).toBe('environment_not_ready')
      const del = await other.send('DELETE', '/api/gsv/inferences/1')
      expect(del.status).toBe(409)
      expect(del.body.code).toBe('environment_not_ready')
      expect((await other.request('/api/gsv/inferences')).status).toBe(200)
      expect((await other.request('/api/gsv/inferences/params')).status).toBe(200)
    } finally {
      await other.close()
    }
  })
})
