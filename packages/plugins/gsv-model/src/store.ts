// GSV 模型、参考音频的业务逻辑：数据库加文件，不含 HTTP。
// 文件放在 <数据目录>/gsv/<角色编号>/ 下，数据库里存相对位置，数据目录搬家也不会断。
import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  ErrorCodes,
  REFERENCE_MAX_SECONDS,
  REFERENCE_MIN_SECONDS,
  languages,
  modelVersions,
  type AddReferenceInput,
  type Character,
  type DeletionTarget,
  type Language,
  type ModelFiles,
  type ModelVersion,
  type Reference,
  type ReferenceFile,
  type RegisterTrainedModelInput,
  type StagedDeletion,
  type TableHandle,
  type TransferMode,
  type VoiceModel,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { InvalidAudioError } from './audio'
import { Trash, place } from './files'

export interface ReferenceRow extends Record<string, unknown> {
  id: number
  character_id: number
  text: string
  language: string
  duration: number
  note: string
  source: string
  slice_id: number | null
  path: string
  created_at: string
}

export interface ModelRow extends Record<string, unknown> {
  id: number
  character_id: number
  name: string
  note: string
  version: string
  base_model: string | null
  source: string
  training_id: number | null
  dataset_version: string | null
  gpt_path: string
  sovits_path: string
  is_default: number
  created_at: string
}

export interface LastUsedRow extends Record<string, unknown> {
  id: number
  character_id: number
  last_model_id: number | null
  last_reference_id: number | null
}

// 角色不在这个插件的表里，所以不设外键；删角色时由本插件参与连带删除。
export const referenceSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  language TEXT NOT NULL,
  duration REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  slice_id INTEGER,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL`

export const modelSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL,
  base_model TEXT,
  source TEXT NOT NULL,
  training_id INTEGER,
  dataset_version TEXT,
  gpt_path TEXT NOT NULL,
  sovits_path TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`

export const lastUsedSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL UNIQUE,
  last_model_id INTEGER,
  last_reference_id INTEGER`

export interface StoreOptions {
  /** GSV 文件的根目录，即 <数据目录>/gsv。 */
  root: string
  references: TableHandle<ReferenceRow>
  models: TableHandle<ModelRow>
  lastUsed: TableHandle<LastUsedRow>
  /** 角色是否还在、它的语言。 */
  character(id: number): Character | undefined
  identifyWeights(files: { gptPath: string; sovitsPath: string }): Promise<{ version: string }>
  probeDuration(file: string): Promise<number>
  /** 按角色的连带删除流程执行删除：先让各参与者检查，再暂存、确认。 */
  runDeletion(target: DeletionTarget, own: () => Promise<StagedDeletion>): Promise<void>
}

export function toReference(row: ReferenceRow): Reference {
  return {
    id: row.id,
    characterId: row.character_id,
    text: row.text,
    language: row.language as Language,
    duration: row.duration,
    note: row.note,
    source: row.source as Reference['source'],
    sliceId: row.slice_id,
    createdAt: row.created_at,
  }
}

export function toModel(row: ModelRow): VoiceModel {
  return {
    id: row.id,
    characterId: row.character_id,
    name: row.name,
    note: row.note,
    version: row.version as ModelVersion,
    baseModel: row.base_model as ModelVersion | null,
    source: row.source as VoiceModel['source'],
    trainingId: row.training_id,
    datasetVersion: row.dataset_version,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
  }
}

/** 时长写进文案：最多两位小数，去掉多余的零。 */
function seconds(value: number): string {
  return String(Number(value.toFixed(2)))
}

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (languages as readonly string[]).includes(value)
}

export function invalidLanguage(): AppError {
  return new AppError(422, ErrorCodes.invalidLanguage, '语言只能是 zh（中文）或 ja（日语）', {
    allowed: [...languages],
  })
}

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

export class GsvModelStore {
  private readonly trash: Trash

  constructor(private readonly options: StoreOptions) {
    this.trash = new Trash(join(options.root, '.trash'))
  }

  /** 临时文件放这里：与正式目录同一块磁盘，之后改名即可入库。 */
  get tmpDir(): string {
    return join(this.options.root, '.tmp')
  }

  /**
   * 启动时：清掉上次异常退出留下的临时文件和回收目录，
   * 再清掉角色已经不在的记录和文件（角色是在本插件关着时删的）。
   */
  async init(): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true })
    await rm(join(this.options.root, '.trash'), { recursive: true, force: true })
    await mkdir(this.tmpDir, { recursive: true })
    const { references, models, lastUsed } = this.options
    const owners = new Set<number>()
    for (const table of [references, models, lastUsed]) {
      for (const row of table.list(ALL)) owners.add(row.character_id as number)
    }
    for (const characterId of owners) {
      if (this.options.character(characterId)) continue
      references.deleteWhere({ character_id: characterId })
      models.deleteWhere({ character_id: characterId })
      lastUsed.deleteWhere({ character_id: characterId })
      await rm(this.abs(String(characterId)), { recursive: true, force: true })
    }
  }

  private abs(relative: string): string {
    return join(this.options.root, relative)
  }

  requireCharacter(id: number): Character {
    const character = this.options.character(id)
    if (!character) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    return character
  }

  private notOwned(what: string, id: number, characterId: number): AppError {
    return new AppError(422, ErrorCodes.notOwnedByCharacter, `${what} ${id} 不属于角色 ${characterId}`, {
      id,
      characterId,
    })
  }

  // ---- 上次的选择 ----

  /** 上次推理用的模型和参考音频；删掉了的变回 null。 */
  getLastUsed(characterId: number): { modelId: number | null; referenceId: number | null } {
    this.requireCharacter(characterId)
    const row = this.options.lastUsed.find({ character_id: characterId })[0]
    return { modelId: row?.last_model_id ?? null, referenceId: row?.last_reference_id ?? null }
  }

  /** 记下上次推理用的模型和参考音频。 */
  setLastUsed(characterId: number, used: { modelId?: number; referenceId?: number }): void {
    this.requireCharacter(characterId)
    const values: Record<string, number> = {}
    if (used.modelId !== undefined) {
      const model = this.options.models.get(used.modelId)
      if (!model || model.character_id !== characterId) throw this.notOwned('模型', used.modelId, characterId)
      values.last_model_id = used.modelId
    }
    if (used.referenceId !== undefined) {
      const reference = this.options.references.get(used.referenceId)
      if (!reference || reference.character_id !== characterId) {
        throw this.notOwned('参考音频', used.referenceId, characterId)
      }
      values.last_reference_id = used.referenceId
    }
    if (!Object.keys(values).length) return
    const { lastUsed } = this.options
    const row = lastUsed.find({ character_id: characterId })[0]
    if (row) lastUsed.update(row.id, values)
    else lastUsed.insert({ character_id: characterId, ...values })
  }

  // ---- 参考音频 ----

  listReferences(characterId: number): Reference[] {
    this.requireCharacter(characterId)
    return this.options.references.find({ character_id: characterId }).map(toReference)
  }

  findReference(id: number): ReferenceFile | undefined {
    const row = this.options.references.get(id)
    return row ? { ...toReference(row), path: this.abs(row.path) } : undefined
  }

  requireReference(id: number): ReferenceFile {
    const reference = this.findReference(id)
    if (!reference) throw AppError.notFound('参考音频不存在', ErrorCodes.referenceNotFound)
    return reference
  }

  /** 参考文本不能为空：为空时 GSV 不会参考原音频的语气。 */
  static checkReferenceText(text: string): void {
    if (!text.trim()) {
      throw new AppError(422, ErrorCodes.referenceTextEmpty, '参考文本不能为空，否则合成时不会参考原音频的语气')
    }
  }

  /**
   * 新的参考音频叫什么：备注为空时自动叫“参考 N”。
   * N 取这个角色现有“参考 数字”里最大的加一；别的备注不参与计数。
   */
  private nextReferenceNote(characterId: number): string {
    let max = 0
    for (const row of this.options.references.find({ character_id: characterId })) {
      const match = /^参考\s*(\d+)$/.exec(row.note.trim())
      if (match) max = Math.max(max, Number(match[1]))
    }
    return `参考 ${max + 1}`
  }

  async addReference(characterId: number, input: AddReferenceInput): Promise<Reference> {
    const character = this.requireCharacter(characterId)
    const language = input.language ?? character.language
    if (!isLanguage(language)) throw invalidLanguage()
    GsvModelStore.checkReferenceText(input.text)
    // 备注只在登记时自动补：没写或只有空白都算没备注，改备注时不再自动补。
    const note = input.note?.trim() || this.nextReferenceNote(characterId)

    let duration: number
    try {
      duration = await this.options.probeDuration(input.file)
    } catch (error) {
      if (error instanceof InvalidAudioError) {
        throw new AppError(422, ErrorCodes.invalidAudio, `无法读取这个音频文件：${error.message}`)
      }
      throw error
    }
    if (!(duration >= REFERENCE_MIN_SECONDS && duration <= REFERENCE_MAX_SECONDS)) {
      throw new AppError(
        422,
        ErrorCodes.referenceDurationOutOfRange,
        `参考音频时长需在 ${REFERENCE_MIN_SECONDS} 到 ${REFERENCE_MAX_SECONDS} 秒之间，当前为 ${seconds(duration)} 秒`,
        { duration: Number(duration.toFixed(2)), min: REFERENCE_MIN_SECONDS, max: REFERENCE_MAX_SECONDS },
      )
    }

    // 扩展名只留字母数字，免得文件名里带出奇怪的字符。
    const ext = extname(input.file).toLowerCase().replace(/[^.a-z0-9]/g, '')
    const relative = join(String(characterId), 'references', `${randomUUID()}${ext}`)
    await place(input.file, this.abs(relative), input.transfer ?? 'copy')
    try {
      const row = this.options.references.insert({
        character_id: characterId,
        text: input.text,
        language,
        duration,
        note,
        source: input.sliceId === undefined ? 'upload' : 'slice',
        slice_id: input.sliceId ?? null,
        path: relative,
        created_at: new Date().toISOString(),
      })
      return toReference(row)
    } catch (error) {
      await rm(this.abs(relative), { force: true })
      throw error
    }
  }

  updateReference(id: number, patch: { text?: string; language?: Language; note?: string }): Reference {
    this.requireReference(id)
    if (patch.text !== undefined) GsvModelStore.checkReferenceText(patch.text)
    const values: Record<string, string> = {}
    if (patch.text !== undefined) values.text = patch.text
    if (patch.language !== undefined) values.language = patch.language
    if (patch.note !== undefined) values.note = patch.note
    if (!Object.keys(values).length) return this.requireReference(id)
    return toReference(this.options.references.update(id, values)!)
  }

  // ---- 模型 ----

  listModels(characterId: number): VoiceModel[] {
    this.requireCharacter(characterId)
    return this.options.models.find({ character_id: characterId }).map(toModel)
  }

  findModel(id: number): ModelFiles | undefined {
    const row = this.options.models.get(id)
    return row
      ? { ...toModel(row), gptPath: this.abs(row.gpt_path), sovitsPath: this.abs(row.sovits_path) }
      : undefined
  }

  requireModel(id: number): ModelFiles {
    const model = this.findModel(id)
    if (!model) throw AppError.notFound('模型不存在', ErrorCodes.modelNotFound)
    return model
  }

  updateModel(id: number, patch: { name?: string; note?: string; isDefault?: boolean }): VoiceModel {
    const model = this.requireModel(id)
    const values: Record<string, string | number> = {}
    if (patch.name !== undefined) values.name = patch.name
    if (patch.note !== undefined) values.note = patch.note
    if (patch.isDefault !== undefined) values.is_default = patch.isDefault ? 1 : 0
    if (!Object.keys(values).length) return toModel(this.options.models.get(id)!)
    const { models } = this.options
    // 同一个角色至多一个默认：设新的默认和取消旧的在一个事务里。
    return models.transaction(() => {
      if (patch.isDefault) {
        for (const row of models.find({ character_id: model.characterId, is_default: 1 })) {
          models.update(row.id, { is_default: 0 })
        }
      }
      return toModel(models.update(id, values)!)
    })
  }

  /** 导入外部训练好的一对权重：版本由权重识别，前端不填。 */
  async importModel(
    characterId: number,
    input: { name: string; note: string; gptFile: string; sovitsFile: string; transfer?: TransferMode },
  ): Promise<VoiceModel> {
    this.requireCharacter(characterId)
    // 识别失败（文件不对、两份版本对不上）由 GSV 适配抛 422。
    const { version } = await this.options.identifyWeights({ gptPath: input.gptFile, sovitsPath: input.sovitsFile })
    if (!(modelVersions as readonly string[]).includes(version)) {
      throw new AppError(
        422,
        ErrorCodes.unsupportedModelVersion,
        `权重的版本是 ${version}，首版只支持 ${modelVersions.join('、')}`,
        { version, supported: [...modelVersions] },
      )
    }
    return this.storeModel(characterId, {
      name: input.name,
      note: input.note,
      gptFile: input.gptFile,
      sovitsFile: input.sovitsFile,
      version: version as ModelVersion,
      baseModel: null,
      source: 'imported',
      trainingId: null,
      datasetVersion: null,
      transfer: input.transfer ?? 'move',
    })
  }

  /** 登记训练得到的模型：版本、底模和数据集版本号由训练流程给出。 */
  async registerTrainedModel(characterId: number, input: RegisterTrainedModelInput): Promise<VoiceModel> {
    this.requireCharacter(characterId)
    for (const version of [input.version, input.baseModel]) {
      if (!(modelVersions as readonly string[]).includes(version)) {
        throw new AppError(422, ErrorCodes.unsupportedModelVersion, `不支持的模型版本：${version}`, {
          version,
          supported: [...modelVersions],
        })
      }
    }
    return this.storeModel(characterId, {
      name: input.name,
      note: input.note ?? '',
      gptFile: input.gptFile,
      sovitsFile: input.sovitsFile,
      version: input.version,
      baseModel: input.baseModel,
      source: 'trained',
      trainingId: input.trainingId,
      datasetVersion: input.datasetVersion,
      transfer: input.transfer ?? 'copy',
    })
  }

  private async storeModel(
    characterId: number,
    input: {
      name: string
      note: string
      gptFile: string
      sovitsFile: string
      version: ModelVersion
      baseModel: ModelVersion | null
      source: VoiceModel['source']
      trainingId: number | null
      datasetVersion: string | null
      transfer: TransferMode
    },
  ): Promise<VoiceModel> {
    const folder = join(String(characterId), 'models', randomUUID())
    const gpt = join(folder, 'gpt.ckpt')
    const sovits = join(folder, 'sovits.pth')
    try {
      await place(input.gptFile, this.abs(gpt), input.transfer)
      await place(input.sovitsFile, this.abs(sovits), input.transfer)
      const { models } = this.options
      const row = models.insert({
        character_id: characterId,
        // 角色的第一个模型自动成为默认。
        is_default: models.find({ character_id: characterId }).length ? 0 : 1,
        name: input.name,
        note: input.note,
        version: input.version,
        base_model: input.baseModel,
        source: input.source,
        training_id: input.trainingId,
        dataset_version: input.datasetVersion,
        gpt_path: gpt,
        sovits_path: sovits,
        created_at: new Date().toISOString(),
      })
      return toModel(row)
    } catch (error) {
      await rm(this.abs(folder), { recursive: true, force: true })
      throw error
    }
  }

  // ---- 删除 ----

  deleteReference(id: number): Promise<void> {
    const reference = this.requireReference(id)
    return this.options.runDeletion({ kind: 'reference', id, characterId: reference.characterId }, () =>
      this.stageReference(id),
    )
  }

  deleteModel(id: number): Promise<void> {
    const model = this.requireModel(id)
    return this.options.runDeletion({ kind: 'model', id, characterId: model.characterId }, () => this.stageModel(id))
  }

  /**
   * 暂存自己这部分的删除：先把文件挪进回收目录，再在一个事务里删数据库的行。
   * 数据库那一步失败，文件挪回去；确认时才真删文件。
   */
  private async stageRows(
    files: string[],
    removeRows: () => void,
    restoreRows: () => void,
  ): Promise<StagedDeletion> {
    const trashed = await this.trash.take(files)
    try {
      removeRows()
    } catch (error) {
      await trashed.restore()
      throw error
    }
    return {
      commit: () => trashed.discard(),
      rollback: async () => {
        restoreRows()
        await trashed.restore()
      },
    }
  }

  private stageReference(id: number): Promise<StagedDeletion> {
    const { lastUsed, references } = this.options
    const row = references.get(id)!
    const used = lastUsed.find({ character_id: row.character_id })[0]
    return this.stageRows(
      [this.abs(row.path)],
      () =>
        references.transaction(() => {
          references.delete(id)
          if (used?.last_reference_id === id) lastUsed.update(used.id, { last_reference_id: null })
        }),
      () => {
        references.insert(row as never)
        if (used?.last_reference_id === id) lastUsed.update(used.id, { last_reference_id: id })
      },
    )
  }

  private stageModel(id: number): Promise<StagedDeletion> {
    const { lastUsed, models } = this.options
    const row = models.get(id)!
    const used = lastUsed.find({ character_id: row.character_id })[0]
    return this.stageRows(
      // 一对权重放在同一个目录里，整个目录一起挪。
      [this.abs(join(row.gpt_path, '..'))],
      () =>
        models.transaction(() => {
          models.delete(id)
          if (used?.last_model_id === id) lastUsed.update(used.id, { last_model_id: null })
        }),
      () => {
        models.insert(row as never)
        if (used?.last_model_id === id) lastUsed.update(used.id, { last_model_id: id })
      },
    )
  }

  /** 删除角色时的暂存：整个角色目录挪进回收目录，记录删掉但留着原样。 */
  stageCharacter(characterId: number): Promise<StagedDeletion> {
    const { references, models, lastUsed } = this.options
    const referenceRows = references.find({ character_id: characterId })
    const modelRows = models.find({ character_id: characterId })
    const usedRows = lastUsed.find({ character_id: characterId })
    return this.stageRows(
      [this.abs(String(characterId))],
      () =>
        references.transaction(() => {
          references.deleteWhere({ character_id: characterId })
          models.deleteWhere({ character_id: characterId })
          lastUsed.deleteWhere({ character_id: characterId })
        }),
      () => {
        for (const row of referenceRows) references.insert(row as never)
        for (const row of modelRows) models.insert(row as never)
        for (const row of usedRows) lastUsed.insert(row as never)
      },
    )
  }
}
