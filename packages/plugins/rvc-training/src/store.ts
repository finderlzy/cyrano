// RVC 训练记录的存取：数据库加中间产物目录，不含 HTTP。
// 中间产物（取回的权重和索引）在登记成模型前放在这里，登记后清掉。
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  RvcTraining,
  RvcTrainingParams,
  StagedDeletion,
  TableHandle,
  TaskStatus,
} from '@cyrano/shared'

export interface RvcTrainingRow extends Record<string, unknown> {
  id: number
  character_id: number
  dataset_id: number
  dataset_version: string
  slice_ids: string
  model_name: string
  params: string
  task_id: number
  model_id: number | null
  created_at: string
}

export const rvcTrainingSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  dataset_id INTEGER NOT NULL,
  dataset_version TEXT NOT NULL,
  slice_ids TEXT NOT NULL,
  model_name TEXT NOT NULL,
  params TEXT NOT NULL,
  task_id INTEGER NOT NULL DEFAULT 0,
  model_id INTEGER,
  created_at TEXT NOT NULL`

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

export class RvcTrainingStore {
  constructor(
    private readonly root: string,
    private readonly table: TableHandle<RvcTrainingRow>,
    private readonly taskStatus: (id: number) => TaskStatus | undefined,
    private readonly characterExists: (id: number) => boolean,
  ) {}

  dir(id: number): string {
    return join(this.root, String(id))
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true })
    for (const row of this.table.list(ALL)) {
      if (this.characterExists(row.character_id)) continue
      this.table.delete(row.id)
      await rm(this.dir(row.id), { recursive: true, force: true })
    }
    const known = new Set(this.table.list(ALL).map((row) => String(row.id)))
    if (!existsSync(this.root)) return
    for (const entry of await readdir(this.root)) {
      if (/^\d+$/.test(entry) && !known.has(entry)) {
        await rm(join(this.root, entry), { recursive: true, force: true })
      }
    }
  }

  private view(row: RvcTrainingRow): RvcTraining {
    return {
      id: row.id,
      characterId: row.character_id,
      datasetId: row.dataset_id,
      datasetVersion: row.dataset_version,
      sliceIds: JSON.parse(row.slice_ids) as number[],
      modelName: row.model_name,
      params: JSON.parse(row.params) as RvcTrainingParams,
      taskId: row.task_id,
      status: this.taskStatus(row.task_id) ?? 'failed',
      modelId: row.model_id,
      createdAt: row.created_at,
    }
  }

  create(input: {
    characterId: number
    datasetId: number
    datasetVersion: string
    sliceIds: number[]
    modelName: string
    params: RvcTrainingParams
  }): RvcTraining {
    return this.view(this.table.insert({
      character_id: input.characterId,
      dataset_id: input.datasetId,
      dataset_version: input.datasetVersion,
      slice_ids: JSON.stringify(input.sliceIds),
      model_name: input.modelName,
      params: JSON.stringify(input.params),
      task_id: 0,
      model_id: null,
      created_at: new Date().toISOString(),
    }))
  }

  get(id: number): RvcTraining | undefined {
    const row = this.table.get(id)
    return row ? this.view(row) : undefined
  }

  list(characterId?: number): RvcTraining[] {
    const rows = characterId === undefined
      ? this.table.list({ ...ALL, orderBy: 'id', direction: 'desc' })
      : this.table.find({ character_id: characterId }, { orderBy: 'id', direction: 'desc' })
    return rows.map((row) => this.view(row))
  }

  idsOfDataset(datasetId: number): number[] {
    return this.table.find({ dataset_id: datasetId }).map((row) => row.id)
  }

  setTask(id: number, taskId: number): void {
    this.table.update(id, { task_id: taskId })
  }

  setModel(id: number, modelId: number): void {
    this.table.update(id, { model_id: modelId })
  }

  async remove(id: number): Promise<void> {
    this.table.delete(id)
    await rm(this.dir(id), { recursive: true, force: true })
  }

  async clearWork(id: number): Promise<void> {
    await rm(this.dir(id), { recursive: true, force: true })
  }

  async stageCharacter(characterId: number): Promise<StagedDeletion> {
    const rows = this.table.find({ character_id: characterId })
    this.table.deleteWhere({ character_id: characterId })
    return {
      commit: async () => {
        for (const row of rows) await rm(this.dir(row.id), { recursive: true, force: true })
      },
      rollback: () => {
        this.table.transaction(() => {
          for (const row of rows) this.table.insert(row as never)
        })
      },
    }
  }
}
