// 训练记录的存取：数据库加中间产物目录，不含 HTTP。
// 中间产物（清单、特征、续训存档、权重）放在 <中间产物目录>/trainings/<编号>/，随时可清；
// 训练出的模型登记后归 GSV 模型插件，不在这里。
import { existsSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ModelVersion,
  StagedDeletion,
  TableHandle,
  TaskStatus,
  Training,
  TrainingParams,
} from '@cyrano/shared'

export interface TrainingRow extends Record<string, unknown> {
  id: number
  character_id: number
  dataset_id: number
  dataset_version: string
  slice_ids: string
  base_model: string
  model_name: string
  params: string
  task_id: number
  model_id: number | null
  created_at: string
}

// 角色和数据集不在这个插件的表里，所以不设外键；数据集删掉后记录照样留着当历史。
// 版本号和切片编号在训练开始时记下，之后数据集怎么改都不动它们。
export const trainingSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  dataset_id INTEGER NOT NULL,
  dataset_version TEXT NOT NULL,
  slice_ids TEXT NOT NULL,
  base_model TEXT NOT NULL,
  model_name TEXT NOT NULL,
  params TEXT NOT NULL,
  task_id INTEGER NOT NULL DEFAULT 0,
  model_id INTEGER,
  created_at TEXT NOT NULL`

export interface TrainingStoreOptions {
  /** <中间产物目录>/trainings */
  root: string
  table: TableHandle<TrainingRow>
  taskStatus(taskId: number): TaskStatus | undefined
}

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

export class TrainingStore {
  constructor(private readonly options: TrainingStoreOptions) {}

  dir(id: number): string {
    return join(this.options.root, String(id))
  }

  /**
   * 启动时：角色不在的记录连同中间产物删掉；数据集不在的只删中间产物，记录留着；
   * 没有记录对应的目录也删掉。这些都是本插件关着时发生的删除留下的。
   */
  async init(alive: { character(id: number): boolean; dataset(id: number): boolean }): Promise<void> {
    const { table } = this.options
    for (const row of table.list(ALL)) {
      if (!alive.character(row.character_id)) {
        table.delete(row.id)
        await rm(this.dir(row.id), { recursive: true, force: true })
      } else if (!alive.dataset(row.dataset_id)) {
        await rm(this.dir(row.id), { recursive: true, force: true })
      }
    }
    if (!existsSync(this.options.root)) return
    const known = new Set(table.list(ALL).map((row) => row.id))
    for (const name of readdirSync(this.options.root)) {
      if (/^\d+$/.test(name) && !known.has(Number(name))) {
        await rm(join(this.options.root, name), { recursive: true, force: true })
      }
    }
  }

  private view(row: TrainingRow): Training {
    return {
      id: row.id,
      characterId: row.character_id,
      datasetId: row.dataset_id,
      datasetVersion: row.dataset_version,
      sliceIds: JSON.parse(row.slice_ids) as number[],
      baseModel: row.base_model as ModelVersion,
      modelName: row.model_name,
      params: JSON.parse(row.params) as TrainingParams,
      taskId: row.task_id,
      // 任务记录不会被删；万一找不到，按失败显示，免得界面一直等。
      status: this.options.taskStatus(row.task_id) ?? 'failed',
      modelId: row.model_id,
      createdAt: row.created_at,
    }
  }

  create(input: {
    characterId: number
    datasetId: number
    datasetVersion: string
    sliceIds: number[]
    baseModel: ModelVersion
    modelName: string
    params: TrainingParams
  }): Training {
    return this.view(
      this.options.table.insert({
        character_id: input.characterId,
        dataset_id: input.datasetId,
        dataset_version: input.datasetVersion,
        slice_ids: JSON.stringify(input.sliceIds),
        base_model: input.baseModel,
        model_name: input.modelName,
        params: JSON.stringify(input.params),
        task_id: 0,
        model_id: null,
        created_at: new Date().toISOString(),
      }),
    )
  }

  get(id: number): Training | undefined {
    const row = this.options.table.get(id)
    return row ? this.view(row) : undefined
  }

  list(filter: { characterId?: number; datasetId?: number }): Training[] {
    const where: Record<string, number> = {}
    if (filter.characterId !== undefined) where.character_id = filter.characterId
    if (filter.datasetId !== undefined) where.dataset_id = filter.datasetId
    const rows = Object.keys(where).length ? this.options.table.find(where) : this.options.table.list({ ...ALL, orderBy: 'id' })
    return rows.map((row) => this.view(row))
  }

  idsOfDataset(datasetId: number): number[] {
    return this.options.table.find({ dataset_id: datasetId }).map((row) => row.id)
  }

  setTask(id: number, taskId: number): void {
    this.options.table.update(id, { task_id: taskId })
  }

  setModel(id: number, modelId: number): void {
    this.options.table.update(id, { model_id: modelId })
  }

  async remove(id: number): Promise<void> {
    this.options.table.delete(id)
    await rm(this.dir(id), { recursive: true, force: true })
  }

  /** 只删中间产物，记录留着。 */
  async clearWork(id: number): Promise<void> {
    await rm(this.dir(id), { recursive: true, force: true })
  }

  /** 删除角色时的暂存：记录删掉但留着原样；确认时才删中间产物，撤回时把记录放回去。 */
  stageCharacter(characterId: number): StagedDeletion {
    const { table } = this.options
    const rows = table.find({ character_id: characterId })
    table.deleteWhere({ character_id: characterId })
    return {
      commit: async () => {
        for (const row of rows) await rm(this.dir(row.id), { recursive: true, force: true })
      },
      rollback: () => {
        table.transaction(() => {
          for (const row of rows) table.insert(row as never)
        })
      },
    }
  }
}
