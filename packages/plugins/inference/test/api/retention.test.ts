// 推理记录按时间自动清理，对着 docs/api.md 第 7 节和 docs/plugins.md 第 6 节写：
// 保留天数在插件配置文件里调，默认 7 天；启动时清一次，之后定时清；排队或进行中的不删。
// 保留天数设得极短（约 1.7 秒），靠重启触发启动时的那次清理。
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { prepare, startHarness, type Harness } from './helpers'

const shortDays = 2 / 86400
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

describe('推理记录按时间自动清理', () => {
  it('超过保留天数的记录和音频在启动时删掉，没超过的留着', async () => {
    h = await startHarness({ inferenceSettings: { retentionDays: shortDays } })
    const { character, reference, model } = await prepare(h)
    const ids = { characterId: character.id, modelId: model.id, referenceId: reference.id }
    const old = await h.infer({ ...ids, text: '旧的' })
    await h.waitTask(old.taskId)
    const oldAudio = join(h.dataDir, 'inferences', String(character.id), `${old.id}.wav`)
    expect(existsSync(oldAudio)).toBe(true)

    await sleep(2200)
    const fresh = await h.infer({ ...ids, text: '新的' })
    await h.waitTask(fresh.taskId)
    await h.restart()

    expect((await h.request(`/api/gsv/inferences/${old.id}`)).status).toBe(404)
    expect(existsSync(oldAudio)).toBe(false)
    expect((await h.request(`/api/gsv/inferences/${fresh.id}`)).status).toBe(200)
    expect((await h.request(`/api/gsv/inferences/${fresh.id}/audio`)).status).toBe(200)
  })

  it('排队中的推理即使超过保留天数也不删，合成照常完成', async () => {
    h = await startHarness({ inferenceSettings: { retentionDays: shortDays } })
    const { character, reference } = await prepare(h)
    const slow = await h.model(character.id, 'slow', { loadMs: 4000 })
    const ids = { characterId: character.id, modelId: slow.id, referenceId: reference.id }
    const running = await h.infer({ ...ids, text: '一' })
    const queued = await h.infer({ ...ids, text: '二' })
    await sleep(2200)
    await h.restart()

    // 重启前在跑的那条被标为失败，已经结束，按期删掉；排队的那条还在，并且能合成完。
    expect((await h.request(`/api/gsv/inferences/${running.id}`)).status).toBe(404)
    expect((await h.request(`/api/gsv/inferences/${queued.id}`)).status).toBe(200)
    const task = await h.waitTask(queued.taskId, undefined, 15000)
    expect(task.status).toBe('succeeded')
    expect((await h.request(`/api/gsv/inferences/${queued.id}/audio`)).status).toBe(200)
  }, 30000)

  it('没写设置时保留 7 天：配置文件里的推理插件只有开关，刚做的记录重启后还在', async () => {
    h = await startHarness()
    const { character, reference, model } = await prepare(h)
    const record = await h.infer({ characterId: character.id, modelId: model.id, referenceId: reference.id, text: '你好' })
    await h.waitTask(record.taskId)
    await h.restart()
    expect((await h.request(`/api/gsv/inferences/${record.id}`)).status).toBe(200)
    const saved = JSON.parse(await readFile(join(h.dataDir, 'plugins.json'), 'utf8'))
    expect(saved.plugins.inference).toEqual({ enabled: true })
  })
})
