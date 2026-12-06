// RVC 模型的存取：数据库加用户数据目录下的权重和索引文件，不含 HTTP。
// 文件先写临时名再改名，登记中断不留半个文件；删角色时先挪走再提交，失败能恢复。
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  Character,
  RvcModel,
  RvcModelFiles,
  RegisterRvcModelInput,
  StagedDeletion,
  TableHandle,
} from '@cyrano/shared'

export interface RvcModelRow extends Record<string, unknown> {
  id: number
  character_id: number
  name: string
  source: 'trained' | 'imported'
  training_id: number | null
  dataset_version: string | null
  sample_rate: number
  version: number
  params: string | null
  epochs: number | null
  pitch_method: string | null
  pitch_median: number | null
  weights: string
  index_file: string | null
  is_default: number
  created_at: string
}

export const rvcModelSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  training_id INTEGER,
  dataset_version TEXT,
  sample_rate INTEGER NOT NULL,
  version INTEGER NOT NULL,
  params TEXT,
  epochs INTEGER,
  pitch_method TEXT,
  pitch_median REAL,
  weights TEXT NOT NULL,
  index_file TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

async function moveFile(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  try {
    await rename(source, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await copyFile(source, target)
    await rm(source, { force: true })
  }
}

export class RvcModelStore {
  readonly root: string
  readonly tmpDir: string
  private readonly trashDir: string

  constructor(
    dataDir: string,
    private readonly table: TableHandle<RvcModelRow>,
    private readonly character: (id: number) => Character | undefined,
  ) {
    this.root = join(dataDir, 'rvc')
    this.tmpDir = join(this.root, '.tmp')
    this.trashDir = join(this.root, '.trash')
  }

  async init(): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true })
    await rm(this.trashDir, { recursive: true, force: true })
    await mkdir(this.tmpDir, { recursive: true })
    const owners = new Set(this.table.list(ALL).map((row) => row.character_id))
    for (const characterId of owners) {
      if (this.character(characterId)) continue
      this.table.deleteWhere({ character_id: characterId })
      await rm(join(this.root, String(characterId)), { recursive: true, force: true })
    }
  }

  private abs(path: string): string {
    return join(this.root, path)
  }

  private view(row: RvcModelRow): RvcModel {
    return {
      id: row.id,
      characterId: row.character_id,
      name: row.name,
      source: row.source,
      trainingId: row.training_id,
      datasetVersion: row.dataset_version,
      sampleRate: 40_000,
      version: 2,
      params: row.params ? JSON.parse(row.params) as RvcModel['params'] : null,
      epochs: row.epochs,
      pitchMethod: row.pitch_method as RvcModel['pitchMethod'],
      pitchMedian: row.pitch_median ?? null,
      hasIndex: row.index_file !== null,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
    }
  }

  getModel(id: number): RvcModel | undefined {
    const row = this.table.get(id)
    return row ? this.view(row) : undefined
  }

  getTrainingModel(trainingId: number): RvcModel | undefined {
    const row = this.table.find({ training_id: trainingId, source: 'trained' })[0]
    return row ? this.view(row) : undefined
  }

  listModels(characterId: number): RvcModel[] {
    if (!this.character(characterId)) return []
    return this.table.find({ character_id: characterId }, { orderBy: 'id', direction: 'desc' }).map((row) => this.view(row))
  }

  files(id: number): RvcModelFiles | undefined {
    const row = this.table.get(id)
    if (!row) return undefined
    return { weights: this.abs(row.weights), index: row.index_file ? this.abs(row.index_file) : null }
  }

  async registerModel(characterId: number, input: RegisterRvcModelInput): Promise<RvcModel> {
    if (!this.character(characterId)) throw new Error(`RVC model owner ${characterId} does not exist`)
    const id = randomUUID()
    const weights = join(String(characterId), `${id}.pth`)
    const indexFile = input.index ? join(String(characterId), `${id}.index`) : null
    const weightTarget = this.abs(weights)
    const indexTarget = indexFile ? this.abs(indexFile) : null
    await moveFile(input.weights, weightTarget)
    try {
      if (input.index && indexTarget) await moveFile(input.index, indexTarget)
      const params = input.params ?? null
      const row = this.table.insert({
        character_id: characterId,
        name: input.name.trim(),
        source: input.source,
        training_id: input.trainingId ?? null,
        dataset_version: input.datasetVersion ?? null,
        sample_rate: 40_000,
        version: 2,
        params: params ? JSON.stringify(params) : null,
        epochs: params?.epochs ?? null,
        pitch_method: params?.pitchMethod ?? null,
        pitch_median: input.pitchMedian ?? null,
        weights,
        index_file: indexFile,
        // 角色的第一个模型自动成为默认。
        is_default: this.table.find({ character_id: characterId }).length ? 0 : 1,
        created_at: new Date().toISOString(),
      })
      return this.view(row)
    } catch (error) {
      await Promise.all([
        rm(weightTarget, { force: true }),
        ...(indexTarget ? [rm(indexTarget, { force: true })] : []),
      ])
      throw error
    }
  }

  /** 改名、设置或取消默认。同一个角色至多一个默认，设新的和取消旧的在一个事务里。 */
  update(id: number, patch: { name?: string; isDefault?: boolean }): RvcModel | undefined {
    const row = this.table.get(id)
    if (!row) return undefined
    const values: Record<string, string | number> = {}
    if (patch.name !== undefined) values.name = patch.name
    if (patch.isDefault !== undefined) values.is_default = patch.isDefault ? 1 : 0
    return this.table.transaction(() => {
      if (patch.isDefault) {
        for (const other of this.table.find({ character_id: row.character_id, is_default: 1 })) {
          this.table.update(other.id, { is_default: 0 })
        }
      }
      return this.view(this.table.update(id, values)!)
    })
  }

  async removeModel(id: number): Promise<void> {
    const row = this.table.get(id)
    if (!row) return
    this.table.delete(id)
    await Promise.all([
      rm(this.abs(row.weights), { force: true }),
      ...(row.index_file ? [rm(this.abs(row.index_file), { force: true })] : []),
    ])
  }

  async stageCharacter(characterId: number): Promise<StagedDeletion> {
    const rows = this.table.find({ character_id: characterId })
    const dir = join(this.root, String(characterId))
    const trashed = join(this.trashDir, randomUUID())
    const moved = existsSync(dir)
    if (moved) {
      await mkdir(this.trashDir, { recursive: true })
      await rename(dir, trashed)
    }
    try {
      this.table.deleteWhere({ character_id: characterId })
    } catch (error) {
      if (moved) await rename(trashed, dir)
      throw error
    }
    return {
      commit: () => rm(trashed, { recursive: true, force: true }),
      rollback: async () => {
        this.table.transaction(() => {
          for (const row of rows) this.table.insert(row as never)
        })
        if (moved) await rename(trashed, dir)
      },
    }
  }
}
