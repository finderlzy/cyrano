// 推理记录的存取：记录与音频文件、分页与筛选、删除角色时的暂存与撤回、启动时清理孤儿数据。
// 数据库用真的（临时文件）。
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { plugin as databasePlugin } from '@cyrano/plugin-database'
import type { TableHandle, TaskStatus } from '@cyrano/shared'
import { InferenceStore, inferenceSchema, type InferenceRow } from '../../src/store'

let dir: string
let root: Context
let table: TableHandle<InferenceRow>
let store: InferenceStore
const statuses = new Map<number, TaskStatus>()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-inference-'))
  root = new Context()
  await root.plugin(databasePlugin, { file: join(dir, 'db.sqlite') })
  await root.inject(['database'], (ctx) => {
    table = ctx.database.defineTable<InferenceRow>('inference_inferences', inferenceSchema)
  })
  store = new InferenceStore({
    root: join(dir, 'inferences'),
    table,
    taskStatus: (taskId) => statuses.get(taskId),
  })
  await store.init([1, 2])
})

afterEach(async () => {
  await root.fiber.dispose()
  await rm(dir, { recursive: true, force: true })
  statuses.clear()
})

function create(characterId: number, text = '你好', taskId = 0) {
  const record = store.create({
    characterId,
    modelId: 10,
    referenceId: 20,
    text,
    language: 'zh',
    params: { speed: 1.2 },
  })
  if (taskId) {
    store.setTask(record.id, taskId)
    statuses.set(taskId, 'queued')
  }
  return store.get(record.id)!
}

describe('记录', () => {
  it('新建后能读回，带发起时的全部内容和所属任务的状态', () => {
    const record = create(1, '你好', 7)
    expect(record).toMatchObject({
      characterId: 1,
      modelId: 10,
      referenceId: 20,
      text: '你好',
      language: 'zh',
      params: { speed: 1.2 },
      taskId: 7,
      status: 'queued',
    })
    statuses.set(7, 'succeeded')
    expect(store.get(record.id)!.status).toBe('succeeded')
  })

  it('任务找不到时状态记为失败', () => {
    const record = create(1)
    expect(record.status).toBe('failed')
  })

  it('列表按新到旧分页，可以按角色筛选', () => {
    const ids = [create(1, 'a').id, create(2, 'b').id, create(1, 'c').id]
    const all = store.list({ page: 1, size: 2 })
    expect(all.total).toBe(3)
    expect(all.items.map((item) => item.id)).toEqual([ids[2], ids[1]])
    expect(store.list({ page: 2, size: 2 }).items.map((item) => item.id)).toEqual([ids[0]])
    const mine = store.list({ page: 1, size: 20, characterId: 1 })
    expect(mine.total).toBe(2)
    expect(mine.items.map((item) => item.text)).toEqual(['c', 'a'])
  })
})

describe('音频', () => {
  it('存下的音频放在角色自己的目录里，能取回路径', async () => {
    const record = create(1)
    expect(store.audioPath(record.id)).toBeNull()
    await store.saveAudio(record.id, Buffer.from('RIFF....'))
    const path = store.audioPath(record.id)!
    expect(path.startsWith(join(dir, 'inferences', '1'))).toBe(true)
    expect(readFileSync(path).toString()).toBe('RIFF....')
  })

  it('删除记录连同音频', async () => {
    const record = create(1)
    await store.saveAudio(record.id, Buffer.from('RIFF'))
    const path = store.audioPath(record.id)!
    await store.remove(record.id)
    expect(store.get(record.id)).toBeUndefined()
    expect(existsSync(path)).toBe(false)
  })
})

describe('删除角色：暂存、确认、撤回', () => {
  it('暂存后该角色的记录和音频都不在了，别人的不受影响；确认后不留回收文件', async () => {
    const mine = create(1)
    const other = create(2)
    await store.saveAudio(mine.id, Buffer.from('mine'))
    await store.saveAudio(other.id, Buffer.from('other'))
    const path = store.audioPath(mine.id)!
    const staged = await store.stageCharacter(1)
    expect(store.get(mine.id)).toBeUndefined()
    expect(existsSync(path)).toBe(false)
    expect(store.get(other.id)).toBeDefined()
    await staged.commit()
    expect(existsSync(join(dir, 'inferences', '.trash'))).toBe(false)
    expect(readFileSync(store.audioPath(other.id)!).toString()).toBe('other')
  })

  it('撤回后记录和音频原样回来', async () => {
    const mine = create(1, '原样')
    await store.saveAudio(mine.id, Buffer.from('mine'))
    const path = store.audioPath(mine.id)!
    const staged = await store.stageCharacter(1)
    await staged.rollback()
    expect(store.get(mine.id)).toMatchObject({ id: mine.id, text: '原样', params: { speed: 1.2 } })
    expect(readFileSync(path).toString()).toBe('mine')
  })

  it('没有记录也没有目录的角色也能暂存', async () => {
    const staged = await store.stageCharacter(2)
    await staged.commit()
  })
})

describe('启动时清理孤儿数据', () => {
  it('角色已经不在的记录和音频目录被清掉', async () => {
    const orphan = create(3)
    await store.saveAudio(orphan.id, Buffer.from('orphan'))
    const kept = create(1)
    await store.init([1, 2])
    expect(store.get(orphan.id)).toBeUndefined()
    expect(existsSync(join(dir, 'inferences', '3'))).toBe(false)
    expect(store.get(kept.id)).toBeDefined()
  })
})

describe('过期的记录', () => {
  it('列出早于给定时间发起的记录，按编号升序', () => {
    const old1 = create(1, 'a')
    const fresh = create(2, 'b')
    const old2 = create(2, 'c')
    table.update(old1.id, { created_at: '2026-01-01T00:00:00.000Z' })
    table.update(old2.id, { created_at: '2026-01-02T00:00:00.000Z' })
    expect(store.createdBefore(new Date('2026-01-03T00:00:00.000Z'))).toEqual([old1.id, old2.id])
    expect(store.createdBefore(new Date('2026-01-01T12:00:00.000Z'))).toEqual([old1.id])
    expect(store.createdBefore(new Date('2025-12-31T00:00:00.000Z'))).toEqual([])
    expect(fresh.id).toBeGreaterThan(0)
  })
})
