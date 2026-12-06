// 旧版本留下的数据库文件：里面有第一版结构的同名表（按说话人建的数据集、训练、推理表），
// 新代码启动时按各插件的表结构版本把它们清掉重建，不能因此崩溃；旧数据不迁移，旧表之外的数据不受影响。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'

const dirs: string[] = []
const hosts: Host[] = []

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close()
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

// 第一版的建表语句（只保留与新结构不同、会让新代码出错的部分）。
function writeLegacyDatabase(file: string) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE speaker_speakers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, language TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '', last_model_id INTEGER, last_reference_id INTEGER, created_at TEXT NOT NULL);
    CREATE TABLE dataset_datasets (id INTEGER PRIMARY KEY AUTOINCREMENT, speaker_id INTEGER NOT NULL, name TEXT NOT NULL,
      language TEXT NOT NULL, status TEXT NOT NULL, task_id INTEGER, created_at TEXT NOT NULL);
    CREATE TABLE dataset_materials (id INTEGER PRIMARY KEY AUTOINCREMENT,
      dataset_id INTEGER NOT NULL REFERENCES dataset_datasets(id) ON DELETE CASCADE, name TEXT NOT NULL, path TEXT NOT NULL,
      size INTEGER NOT NULL, duration REAL NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE dataset_slices (id INTEGER PRIMARY KEY AUTOINCREMENT,
      dataset_id INTEGER NOT NULL REFERENCES dataset_datasets(id) ON DELETE CASCADE, idx INTEGER NOT NULL, path TEXT NOT NULL,
      duration REAL NOT NULL, text TEXT NOT NULL, excluded INTEGER NOT NULL DEFAULT 0, peak REAL, rms REAL, clipped INTEGER);
    CREATE TABLE training_trainings (id INTEGER PRIMARY KEY AUTOINCREMENT, speaker_id INTEGER NOT NULL,
      dataset_id INTEGER NOT NULL, base_model TEXT NOT NULL, model_name TEXT NOT NULL, params TEXT NOT NULL,
      task_id INTEGER NOT NULL DEFAULT 0, model_id INTEGER, created_at TEXT NOT NULL);
    CREATE TABLE inference_inferences (id INTEGER PRIMARY KEY AUTOINCREMENT, speaker_id INTEGER NOT NULL,
      model_id INTEGER NOT NULL, reference_id INTEGER NOT NULL, text TEXT NOT NULL, language TEXT NOT NULL,
      params TEXT NOT NULL, task_id INTEGER NOT NULL DEFAULT 0, audio TEXT, created_at TEXT NOT NULL);
  `)
  const now = new Date().toISOString()
  db.prepare('INSERT INTO speaker_speakers (name, language, created_at) VALUES (?, ?, ?)').run('旧说话人', 'zh', now)
  db.prepare('INSERT INTO dataset_datasets (speaker_id, name, language, status, created_at) VALUES (1, ?, ?, ?, ?)').run('旧数据集', 'zh', 'ready', now)
  db.prepare('INSERT INTO dataset_slices (dataset_id, idx, path, duration, text) VALUES (1, 1, ?, 4, ?)').run('1/slices/1.wav', '旧文本')
  db.prepare('INSERT INTO training_trainings (speaker_id, dataset_id, base_model, model_name, params, created_at) VALUES (1, 1, ?, ?, ?, ?)').run('v2Pro', '旧模型', '{}', now)
  db.prepare('INSERT INTO inference_inferences (speaker_id, model_id, reference_id, text, language, params, created_at) VALUES (1, 1, 1, ?, ?, ?, ?)').run('旧文本', 'zh', '{}', now)
  db.close()
}

async function start(prepare: (file: string) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-legacy-'))
  dirs.push(dir)
  prepare(join(dir, 'cyrano.sqlite'))
  const host = await createHost({
    rootDir: dir,
    dataDir: dir,
    port: 0,
    webDist: null,
    quiet: true,
    definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck() }),
  })
  hosts.push(host)
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${host.url}${path}`, init)
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  return { dir, host, request }
}

describe('旧结构的同名表', () => {
  it('所有插件照常启动：数据集、训练、推理的旧表被清掉重建，新代码能正常读写', async () => {
    const { request } = await start(writeLegacyDatabase)
    const plugins = (await request('/api/plugins')).body as Array<{ name: string; enabled: boolean; running: boolean }>
    expect(plugins.filter((plugin) => plugin.enabled && !plugin.running).map((plugin) => plugin.name)).toEqual([])

    // 旧数据不迁移：没有角色，也就没有数据集、训练记录、推理记录。
    expect((await request('/api/characters')).body).toEqual([])
    expect((await request('/api/gsv/trainings')).body).toEqual([])
    expect((await request('/api/gsv/inferences')).body).toMatchObject({ total: 0 })

    // 新结构可用：建角色，数据集随之建好。
    const created = await request('/api/characters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '新角色', language: 'zh' }),
    })
    expect(created.status).toBe(201)
    const dataset = await request(`/api/datasets?characterId=${created.body.id}`)
    expect(dataset.body).toMatchObject({ version: '1.0.0', materialCount: 0 })
  })

  it('已经升级过的库再启动：不再清表，数据还在', async () => {
    const first = await start(writeLegacyDatabase)
    const created = await first.request('/api/characters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '角色甲', language: 'ja' }),
    })
    const datasetId = (await first.request(`/api/datasets?characterId=${created.body.id}`)).body.id
    await first.host.close()
    hosts.pop()

    // 同一个数据目录再启动一次。
    const host = await createHost({
      rootDir: first.dir,
      dataDir: first.dir,
      port: 0,
      webDist: null,
      quiet: true,
      definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck() }),
    })
    hosts.push(host)
    const response = await fetch(`${host.url}/api/datasets/${datasetId}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ characterId: created.body.id, version: '1.0.0' })
  })

  it('旧库里的表结构版本比代码新：对应插件启动失败（不去改它），其余插件不受影响', async () => {
    const { request } = await start((file) => {
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE "_schema_versions" (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)')
      db.prepare('INSERT INTO "_schema_versions" (owner, version) VALUES (?, ?)').run('dataset', 99)
      db.close()
    })
    const plugins = (await request('/api/plugins')).body as Array<{ name: string; enabled: boolean; running: boolean }>
    expect(plugins.find((plugin) => plugin.name === 'dataset')).toMatchObject({ running: false })
    expect(plugins.find((plugin) => plugin.name === 'character')?.running).toBe(true)
  })
})
