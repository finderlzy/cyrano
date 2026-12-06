// RVC 推理记录的存取：数据库加用户数据目录下的输入和输出音频，不含 HTTP。
// 删模型不删推理记录，用过它的输入和输出音频照样保留。
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { RvcInference, StagedDeletion, TableHandle, TaskStatus } from '@cyrano/shared'

export interface RvcInferenceRow extends Record<string, unknown> {
  id: number
  character_id: number
  model_id: number
  input_name: string
  duration: number
  pitch_method: string
  pitch_shift_auto: number
  pitch_shift: number | null
  suggested_pitch_shift: number | null
  input_pitch_median: number | null
  model_pitch_median: number | null
  task_id: number
  input_path: string
  output_path: string
  created_at: string
}

export const rvcInferenceSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  model_id INTEGER NOT NULL,
  input_name TEXT NOT NULL,
  duration REAL NOT NULL,
  pitch_method TEXT NOT NULL,
  pitch_shift_auto INTEGER NOT NULL DEFAULT 0,
  pitch_shift INTEGER,
  suggested_pitch_shift INTEGER,
  input_pitch_median REAL,
  model_pitch_median REAL,
  task_id INTEGER NOT NULL DEFAULT 0,
  input_path TEXT NOT NULL,
  output_path TEXT NOT NULL,
  created_at TEXT NOT NULL`

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

export class RvcInferenceStore {
  readonly root: string
  readonly tmpDir: string

  constructor(
    dataDir: string,
    private readonly table: TableHandle<RvcInferenceRow>,
    private readonly taskStatus: (id: number) => TaskStatus | undefined,
    private readonly characterExists: (id: number) => boolean,
  ) {
    this.root = join(dataDir, 'rvc-inferences')
    this.tmpDir = join(this.root, '.tmp')
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true })
    await rm(this.tmpDir, { recursive: true, force: true })
    await mkdir(this.tmpDir, { recursive: true })
    const characters = new Set(this.table.list(ALL).map((row) => row.character_id))
    for (const characterId of characters) {
      if (this.characterExists(characterId)) continue
      const rows = this.table.find({ character_id: characterId })
      this.table.deleteWhere({ character_id: characterId })
      await rm(join(this.root, String(characterId)), { recursive: true, force: true })
      for (const row of rows) await Promise.all([
        rm(this.abs(row.input_path), { force: true }),
        rm(this.abs(row.output_path), { force: true }),
      ])
    }
  }

  private abs(relative: string): string {
    return join(this.root, relative)
  }

  private view(row: RvcInferenceRow): RvcInference {
    return {
      id: row.id,
      characterId: row.character_id,
      modelId: row.model_id,
      inputName: row.input_name,
      duration: row.duration,
      pitchMethod: row.pitch_method as RvcInference['pitchMethod'],
      pitchShiftAuto: row.pitch_shift_auto === 1,
      // 旧记录发起时没有变调，当时等于不变调。
      pitchShift: row.pitch_shift ?? (row.pitch_shift_auto === 1 ? null : 0),
      suggestedPitchShift: row.suggested_pitch_shift ?? null,
      inputPitchMedian: row.input_pitch_median ?? null,
      modelPitchMedian: row.model_pitch_median ?? null,
      taskId: row.task_id,
      status: this.taskStatus(row.task_id) ?? 'failed',
      createdAt: row.created_at,
    }
  }

  create(input: {
    characterId: number
    modelId: number
    inputFile: string
    inputName: string
    duration: number
    pitchMethod: RvcInference['pitchMethod']
    /** 手填的变调；null 表示自动。 */
    pitchShift: number | null
    modelPitchMedian: number | null
  }): Promise<RvcInference> {
    return this.createAsync(input)
  }

  private async createAsync(input: Parameters<RvcInferenceStore['create']>[0]): Promise<RvcInference> {
    const extension = extname(input.inputName).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.audio'
    const token = randomUUID()
    const inputPath = join(String(input.characterId), `${token}-input${extension}`)
    const outputPath = join(String(input.characterId), `${token}-output.wav`)
    const absoluteInput = this.abs(inputPath)
    await mkdir(dirname(absoluteInput), { recursive: true })
    await copyFile(input.inputFile, absoluteInput)
    try {
      const row = this.table.insert({
        character_id: input.characterId,
        model_id: input.modelId,
        input_name: input.inputName,
        duration: input.duration,
        pitch_method: input.pitchMethod,
        pitch_shift_auto: input.pitchShift === null ? 1 : 0,
        pitch_shift: input.pitchShift,
        suggested_pitch_shift: null,
        input_pitch_median: null,
        model_pitch_median: input.modelPitchMedian,
        task_id: 0,
        input_path: inputPath,
        output_path: outputPath,
        created_at: new Date().toISOString(),
      })
      return this.view(row)
    } catch (error) {
      await rm(absoluteInput, { force: true })
      throw error
    }
  }

  get(id: number): RvcInference | undefined {
    const row = this.table.get(id)
    return row ? this.view(row) : undefined
  }

  list(query: { page: number; size: number; characterId?: number }): {
    items: RvcInference[]
    page: number
    size: number
    total: number
  } {
    const order = { orderBy: 'id', direction: 'desc' as const }
    const offset = (query.page - 1) * query.size
    const rows = query.characterId === undefined
      ? this.table.list({ ...ALL, ...order })
      : this.table.find({ character_id: query.characterId }, order)
    return {
      items: rows.slice(offset, offset + query.size).map((row) => this.view(row)),
      page: query.page,
      size: query.size,
      total: rows.length,
    }
  }

  files(id: number): { input: string; output: string } | undefined {
    const row = this.table.get(id)
    if (!row) return undefined
    return { input: this.abs(row.input_path), output: this.abs(row.output_path) }
  }

  audioPath(id: number): string | undefined {
    const row = this.table.get(id)
    return row ? this.abs(row.output_path) : undefined
  }

  /** 变声任务量出输入音高、定下变调后记进记录。 */
  setPitch(id: number, pitch: { pitchShift: number; suggestedPitchShift: number | null; inputPitchMedian: number | null }): void {
    this.table.update(id, {
      pitch_shift: pitch.pitchShift,
      suggested_pitch_shift: pitch.suggestedPitchShift,
      input_pitch_median: pitch.inputPitchMedian,
    })
  }

  setTask(id: number, taskId: number): void {
    this.table.update(id, { task_id: taskId })
  }

  async saveOutput(id: number, source: string): Promise<void> {
    const row = this.table.get(id)
    if (!row) throw new Error(`RVC inference ${id} does not exist`)
    const target = this.abs(row.output_path)
    await mkdir(dirname(target), { recursive: true })
    try {
      await rename(source, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await copyFile(source, target)
      await rm(source, { force: true })
    }
  }

  async remove(id: number): Promise<void> {
    const row = this.table.get(id)
    if (!row) return
    this.table.delete(id)
    await Promise.all([
      rm(this.abs(row.input_path), { force: true }),
      rm(this.abs(row.output_path), { force: true }),
    ])
  }

  async stageCharacter(characterId: number): Promise<StagedDeletion> {
    const rows = this.table.find({ character_id: characterId })
    const dir = join(this.root, String(characterId))
    const trash = join(this.tmpDir, randomUUID())
    const moved = existsSync(dir)
    if (moved) await rename(dir, trash)
    try {
      this.table.deleteWhere({ character_id: characterId })
    } catch (error) {
      if (moved) await rename(trash, dir)
      throw error
    }
    return {
      commit: () => rm(trash, { recursive: true, force: true }),
      rollback: async () => {
        this.table.transaction(() => {
          for (const row of rows) this.table.insert(row as never)
        })
        if (moved) await rename(trash, dir)
      },
    }
  }
}
