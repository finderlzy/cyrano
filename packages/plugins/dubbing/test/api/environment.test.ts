// 环境没就绪时，配音里只动宿主文件的写操作照常，只有合成被拦下。对应 docs/api.md 1.2 节的例外。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'
import { sampleSrt, startHarness, type Harness } from './helpers'

let h: Harness
let character: { id: number }

beforeAll(async () => {
  h = await startHarness({ environmentNotReady: true })
  character = await h.character()
})

afterAll(async () => {
  await h.close()
})

describe('环境没就绪', () => {
  it('建工程、导入台词、看台词都照常；发起合成返回 409', async () => {
    const project = await h.createProject({ characterId: character.id })
    expect(project.id).toBeGreaterThan(0)
    expect((await h.importSrt(project.id, sampleSrt)).status).toBe(200)
    const detail = await h.project(project.id)
    expect(detail.lineCount).toBe(3)

    const synth = await h.synthesize(project.id)
    expect(synth.status).toBe(409)
    expect(synth.body.code).toBe('environment_not_ready')
  })

  it('按材料新建（含文稿）、看材料清单照常；生成所有需要重新生成的和识别生成台词仍被拦下', async () => {
    expect((await h.request('/api/dubbings/materials')).status).toBe(200)
    const created = await h.createMaterial({ material: 'script', characterId: character.id, text: '你好。再见。' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const regenerate = await h.send('POST', `/api/dubbings/${created.body.id}/regenerate`)
    expect(regenerate.status).toBe(409)
    expect(regenerate.body.code).toBe('environment_not_ready')

    const voice = await h.createMaterial({ material: 'audio', characterId: character.id, files: { file: h.audio } })
    expect(voice.status, JSON.stringify(voice.body)).toBe(201)
    const recognize = await h.send('POST', `/api/dubbings/${voice.body.id}/recognize`, {})
    expect(recognize.status).toBe(409)
    expect(recognize.body.code).toBe('environment_not_ready')
  })

  it('上传参考音频这类要 GSV 的写操作仍被拦下', async () => {
    const file = join(h.root, 'reference.wav')
    writeFileSync(file, makeWav(5))
    const reply = await h.form('/api/gsv/references', { characterId: String(character.id), text: '参考' }, { file })
    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe('environment_not_ready')
  })
})
