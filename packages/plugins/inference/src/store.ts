// 推理记录的存取：数据库加音频文件，不含 HTTP。
// 音频放在 <数据目录>/inferences/<角色编号>/ 下，删除角色时整个目录一起挪走；
// 数据库里存相对位置，数据目录搬家也不会断。
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  Inference,
  InferenceLanguage,
  Paginated,
  StagedDeletion,
  TableHandle,
  TaskStatus,
} from '@cyrano/shared'

export interface InferenceRow extends Record<string, unknown> {
  id: number
  character_id: number
  model_id: number
  reference_id: number
  text: string
  language: string
  params: string
  task_id: number
  audio: string | null
  created_at: string
}

// 模型和参考音频删掉后，记录照样留着当历史，所以不设外键。
export const inferenceSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  model_id INTEGER NOT NULL,
  reference_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  language TEXT NOT NULL,
  params TEXT NOT NULL,
  task_id INTEGER NOT NULL DEFAULT 0,
  audio TEXT,
  created_at TEXT NOT NULL`

export interface InferenceStoreOptions {
  /** 推理文件的根目录，即 <数据目录>/inferences。 */
  root: string
  table: TableHandle<InferenceRow>
  /** 任务当前的状态；任务找不到时返回 undefined。 */
  taskStatus(taskId: number): TaskStatus | undefined
}

export interface CreateInferenceInput {
  characterId: number
  modelId: number
  referenceId: number
  text: string
  language: InferenceLanguage
  params: Record<string, number>
}

export class InferenceStore {
  constructor(private readonly options: InferenceStoreOptions) {}

  private get tmpDir(): string {
    return join(this.options.root, '.tmp')
  }
  private get trashDir(): string {
    return join(this.options.root, '.trash')
  }
  private abs(relative: string): string {
    return join(this.options.root, relative)
  }

  /**
   * 启动时：清掉上次异常退出留下的临时文件和回收目录，
   * 再清掉角色已经不在的记录和音频（角色是在本插件关着时删的）。
   */
  async init(characterIds: number[]): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true })
    await rm(this.trashDir, { recursive: true, force: true })
    await mkdir(this.options.root, { recursive: true })
    const alive = new Set(characterIds)
    const { table } = this.options
    const orphans = new Set(table.list({ limit: Number.MAX_SAFE_INTEGER, offset: 0 }).map((row) => row.character_id))
    for (const name of readdirSync(this.options.root)) {
      if (/^\d+$/.test(name)) orphans.add(Number(name))
    }
    for (const characterId of orphans) {
      if (alive.has(characterId)) continue
      table.deleteWhere({ character_id: characterId })
      await rm(this.abs(String(characterId)), { recursive: true, force: true })
    }
  }

  private view(row: InferenceRow): Inference {
    return {
      id: row.id,
      characterId: row.character_id,
      modelId: row.model_id,
      referenceId: row.reference_id,
      text: row.text,
      language: row.language as InferenceLanguage,
      params: JSON.parse(row.params) as Record<string, number>,
      taskId: row.task_id,
      // 任务记录不会被删；万一找不到，按失败显示，免得界面一直等。
      status: this.options.taskStatus(row.task_id) ?? 'failed',
      createdAt: row.created_at,
    }
  }

  create(input: CreateInferenceInput): Inference {
    const row = this.options.table.insert({
      character_id: input.characterId,
      model_id: input.modelId,
      reference_id: input.referenceId,
      text: input.text,
      language: input.language,
      params: JSON.stringify(input.params),
      task_id: 0,
      audio: null,
      created_at: new Date().toISOString(),
    })
    return this.view(row)
  }

  setTask(id: number, taskId: number): void {
    this.options.table.update(id, { task_id: taskId })
  }

  get(id: number): Inference | undefined {
    const row = this.options.table.get(id)
    return row ? this.view(row) : undefined
  }

  /** 按新到旧排列。 */
  list(query: { page: number; size: number; characterId?: number }): Paginated<Inference> {
    const { table } = this.options
    const order = { orderBy: 'id', direction: 'desc' as const }
    const start = (query.page - 1) * query.size
    if (query.characterId === undefined) {
      return {
        items: table.list({ limit: query.size, offset: start, ...order }).map((row) => this.view(row)),
        page: query.page,
        size: query.size,
        total: table.count(),
      }
    }
    const rows = table.find({ character_id: query.characterId }, order)
    return {
      items: rows.slice(start, start + query.size).map((row) => this.view(row)),
      page: query.page,
      size: query.size,
      total: rows.length,
    }
  }

  /** 早于给定时间发起的记录编号，按编号升序。时间存的是标准时间字符串，可以直接按字符串比较。 */
  createdBefore(cutoff: Date): number[] {
    const before = cutoff.toISOString()
    return this.options.table
      .list({ limit: Number.MAX_SAFE_INTEGER, offset: 0, orderBy: 'id', direction: 'asc' })
      .filter((row) => row.created_at < before)
      .map((row) => row.id)
  }

  /** 音频文件的绝对路径；还没合成出来为 null。 */
  audioPath(id: number): string | null {
    const row = this.options.table.get(id)
    return row?.audio ? this.abs(row.audio) : null
  }

  /** 先写临时文件再改名，合成到一半被打断也不会留下半个音频。 */
  async saveAudio(id: number, audio: Buffer): Promise<void> {
    const row = this.options.table.get(id)
    if (!row) throw new Error(`推理记录 ${id} 不存在`)
    const relative = join(String(row.character_id), `${id}.wav`)
    await mkdir(this.tmpDir, { recursive: true })
    await mkdir(this.abs(String(row.character_id)), { recursive: true })
    const tmp = join(this.tmpDir, `${randomUUID()}.wav`)
    await writeFile(tmp, audio)
    await rename(tmp, this.abs(relative))
    // 写完之后记录被删了（理论上不会：运行中的任务占着它），文件也不留。
    if (!this.options.table.update(id, { audio: relative })) await rm(this.abs(relative), { force: true })
  }

  async remove(id: number): Promise<void> {
    const path = this.audioPath(id)
    this.options.table.delete(id)
    if (path) await rm(path, { force: true })
  }

  /**
   * 删除角色时的暂存：音频目录挪进回收目录，记录删掉但留着原样。
   * 确认时才真删文件；撤回时把记录和目录都放回去。
   */
  async stageCharacter(characterId: number): Promise<StagedDeletion> {
    const { table } = this.options
    const rows = table.find({ character_id: characterId })
    const dir = this.abs(String(characterId))
    const trashed = join(this.trashDir, randomUUID())
    const moved = existsSync(dir)
    if (moved) {
      await mkdir(this.trashDir, { recursive: true })
      await rename(dir, trashed)
    }
    try {
      table.deleteWhere({ character_id: characterId })
    } catch (error) {
      if (moved) await rename(trashed, dir)
      throw error
    }
    return {
      commit: async () => {
        await rm(trashed, { recursive: true, force: true })
        // 回收目录空了就一并删掉，不留空目录。
        if (existsSync(this.trashDir) && !readdirSync(this.trashDir).length) await rm(this.trashDir, { recursive: true, force: true })
      },
      rollback: async () => {
        table.transaction(() => {
          for (const row of rows) table.insert(row as never)
        })
        if (moved) await rename(trashed, dir)
      },
    }
  }
}
