// 数据集、素材、切片的存取：数据库加文件，不含 HTTP。
// 每个角色始终只有一份数据集；版本号跟着素材走，规则见 version.ts。
// 文件按数据集分目录：素材和切片是用户数据，放 <数据目录>/datasets/<编号>/；
// 清洗各步的中间结果随时可清，放 <中间产物目录>/datasets/<编号>/。数据库里存相对位置。
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  ErrorCodes,
  isTaskActive,
  type Dataset,
  type DatasetStatus,
  type DatasetTrainingSnapshot,
  type GsvTrainingEntry,
  type Language,
  type Material,
  type Paginated,
  type Slice,
  type SliceHint,
  type StagedDeletion,
  type TableHandle,
  type TaskStatus,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { needsRecognition, sliceHints } from './quality'
import { INITIAL_VERSION, bumpForAdd, bumpForRemove, bumpForReplace } from './version'
import { readWavStats } from './wav'

export interface DatasetRow extends Record<string, unknown> {
  id: number
  character_id: number
  version: string
  updated_at: string
  task_id: number | null
  /** 用户声明素材已经切好：发起清洗时跳过切片。 */
  presliced: number
  created_at: string
}

export interface MaterialRow extends Record<string, unknown> {
  id: number
  dataset_id: number
  name: string
  path: string
  size: number
  duration: number
  cleaned: number
  /** 导入的已清洗音频：不走常规清洗。 */
  imported: number
  created_at: string
}

export interface SliceRow extends Record<string, unknown> {
  id: number
  dataset_id: number
  material_id: number | null
  idx: number
  path: string
  duration: number
  text: string
  excluded: number
  reviewed: number
  peak: number | null
  rms: number | null
  clipped: number | null
}

// 角色不在这个插件的表里，所以不设外键；一个角色只有一份数据集（character_id 唯一）。
// 素材和切片随数据集删掉。
export const datasetSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL UNIQUE,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  task_id INTEGER,
  presliced INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`

export const materialSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL REFERENCES dataset_datasets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  duration REAL NOT NULL,
  cleaned INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`

export const sliceSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL REFERENCES dataset_datasets(id) ON DELETE CASCADE,
  material_id INTEGER,
  idx INTEGER NOT NULL,
  path TEXT NOT NULL,
  duration REAL NOT NULL,
  text TEXT NOT NULL,
  excluded INTEGER NOT NULL DEFAULT 0,
  reviewed INTEGER NOT NULL DEFAULT 0,
  peak REAL,
  rms REAL,
  clipped INTEGER`

export interface StoreOptions {
  /** <数据目录>/datasets */
  root: string
  /** <中间产物目录>/datasets */
  workRoot: string
  datasets: TableHandle<DatasetRow>
  materials: TableHandle<MaterialRow>
  slices: TableHandle<SliceRow>
  /** 任务当前的状态；找不到返回 undefined。 */
  taskStatus(taskId: number): TaskStatus | undefined
  /** 角色当前的语言；角色不在返回 undefined。数据集的语言跟着角色走。 */
  characterLanguage(characterId: number): Language | undefined
}

export interface SliceQuery {
  page: number
  size: number
  excluded?: boolean
  flagged?: boolean
  reviewed?: boolean
}

/** 一份待收进数据集的素材：临时文件已经在数据目录所在的磁盘上。 */
export interface MaterialInput {
  file: string
  name: string
  size: number
  duration: number
}

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }

function datasetNotFound(): AppError {
  return AppError.notFound('数据集不存在', ErrorCodes.datasetNotFound)
}

// 清洗产出的文件名以素材编号开头（编号_序号.wav），据此知道切片出自哪份素材。
function materialIdOf(fileName: string): number | null {
  const match = /^(\d+)[_.]/.exec(fileName)
  return match ? Number(match[1]) : null
}

export class DatasetStore {
  constructor(private readonly options: StoreOptions) {}

  get tmpDir(): string {
    return join(this.options.root, '.tmp')
  }
  private get trashDir(): string {
    return join(this.options.root, '.trash')
  }
  private abs(relative: string): string {
    return join(this.options.root, relative)
  }
  dataDir(id: number): string {
    return this.abs(String(id))
  }
  workDir(id: number): string {
    return join(this.options.workRoot, String(id))
  }

  /**
   * 启动时：清掉临时文件和回收目录；再清掉角色已经不在的数据集（角色是在本插件关着时删的），
   * 以及没有记录对应的目录；最后给还没有数据集的角色补建一份。
   */
  async init(characterIds: number[]): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true })
    await rm(this.trashDir, { recursive: true, force: true })
    await mkdir(this.options.root, { recursive: true })
    const alive = new Set(characterIds)
    for (const row of this.options.datasets.list(ALL)) {
      if (!alive.has(row.character_id)) await this.purge(row.id)
    }
    const known = new Set(this.options.datasets.list(ALL).map((row) => row.id))
    for (const root of [this.options.root, this.options.workRoot]) {
      if (!existsSync(root)) continue
      for (const name of readdirSync(root)) {
        if (/^\d+$/.test(name) && !known.has(Number(name))) await rm(join(root, name), { recursive: true, force: true })
      }
    }
    for (const characterId of characterIds) this.ensureFor(characterId)
  }

  // ---- 数据集 ----

  private view(row: DatasetRow): Dataset {
    const { materials, slices } = this.options
    const materialRows = materials.find({ dataset_id: row.id })
    const sliceRows = slices.find({ dataset_id: row.id })
    const kept = sliceRows.filter((slice) => slice.excluded === 0)
    const keptHints = kept.map((slice) => this.hintsOf(slice))
    return {
      id: row.id,
      characterId: row.character_id,
      language: this.options.characterLanguage(row.character_id) ?? 'zh',
      status: this.statusOf(row),
      version: row.version,
      updatedAt: row.updated_at,
      taskId: row.task_id,
      presliced: row.presliced === 1,
      materialCount: materialRows.length,
      pendingMaterialCount: materialRows.filter((material) => material.cleaned === 0 && material.imported === 0).length,
      sliceCount: sliceRows.length,
      keptSliceCount: kept.length,
      flaggedSliceCount: keptHints.filter((hints) => hints.length > 0).length,
      reRecognizeSliceCount: keptHints.filter(needsRecognition).length,
      unreviewedCount: kept.filter((slice) => slice.reviewed === 0).length,
      totalDuration: Number(kept.reduce((sum, slice) => sum + slice.duration, 0).toFixed(3)),
      createdAt: row.created_at,
    }
  }

  // 清洗中以任务为准：任务还在排队或运行就是清洗中；其余都是空闲。
  private statusOf(row: DatasetRow): DatasetStatus {
    const task = row.task_id === null ? undefined : this.options.taskStatus(row.task_id)
    return task && isTaskActive(task) ? 'preprocessing' : 'idle'
  }

  get(id: number): Dataset | undefined {
    const row = this.options.datasets.get(id)
    return row ? this.view(row) : undefined
  }

  require(id: number): Dataset {
    const dataset = this.get(id)
    if (!dataset) throw datasetNotFound()
    return dataset
  }

  getByCharacter(characterId: number): Dataset | undefined {
    const row = this.options.datasets.find({ character_id: characterId })[0]
    return row ? this.view(row) : undefined
  }

  /** 角色的数据集；没有就按初始版本号建一份空的（已有就原样返回）。 */
  ensureFor(characterId: number, version = INITIAL_VERSION): Dataset {
    const existing = this.getByCharacter(characterId)
    if (existing) return existing
    const now = new Date().toISOString()
    const row = this.options.datasets.insert({
      character_id: characterId,
      version,
      updated_at: now,
      task_id: null,
      presliced: 0,
      created_at: now,
    })
    return this.view(row)
  }

  setTask(id: number, taskId: number): void {
    this.options.datasets.update(id, { task_id: taskId })
  }

  /** 记下或撤回“用户声明素材已经切好”；不改版本号。 */
  setPresliced(id: number, presliced: boolean): Dataset {
    this.options.datasets.update(id, { presliced: presliced ? 1 : 0 })
    return this.require(id)
  }

  /** 删掉记录和两处目录，不可撤回。 */
  async purge(id: number): Promise<void> {
    const { datasets, materials, slices } = this.options
    datasets.transaction(() => {
      materials.deleteWhere({ dataset_id: id })
      slices.deleteWhere({ dataset_id: id })
      datasets.delete(id)
    })
    await rm(this.dataDir(id), { recursive: true, force: true })
    await rm(this.workDir(id), { recursive: true, force: true })
  }

  /**
   * 删除数据集并立刻给同一个角色建一份空的：版本号在被删的版本号上第一段加 1、后两段归零。
   * 返回被删的和新建的。
   */
  async replaceWithEmpty(id: number): Promise<{ removed: Dataset; created: Dataset }> {
    const row = this.options.datasets.get(id)
    if (!row) throw datasetNotFound()
    const removed = this.view(row)
    await this.purge(id)
    return { removed, created: this.ensureFor(row.character_id, bumpForReplace(row.version)) }
  }

  /**
   * 删除角色时的暂存：数据集的用户数据目录挪进回收目录，记录删掉但留着原样。
   * 确认时才真删文件（连同中间产物）；撤回时把记录和目录都放回去。
   */
  async stageCharacter(characterId: number): Promise<StagedDeletion & { datasets: Dataset[] }> {
    const { datasets, materials, slices } = this.options
    const rows = datasets.find({ character_id: characterId })
    const views = rows.map((row) => this.view(row))
    const materialRows = rows.flatMap((row) => materials.find({ dataset_id: row.id }))
    const sliceRows = rows.flatMap((row) => slices.find({ dataset_id: row.id }))
    const batch = join(this.trashDir, randomUUID())
    const moved: number[] = []
    const restoreFiles = async () => {
      for (const id of moved) await rename(join(batch, String(id)), this.dataDir(id))
      await rm(batch, { recursive: true, force: true })
    }
    try {
      for (const row of rows) {
        if (!existsSync(this.dataDir(row.id))) continue
        await mkdir(batch, { recursive: true })
        await rename(this.dataDir(row.id), join(batch, String(row.id)))
        moved.push(row.id)
      }
      datasets.transaction(() => {
        for (const row of rows) {
          materials.deleteWhere({ dataset_id: row.id })
          slices.deleteWhere({ dataset_id: row.id })
          datasets.delete(row.id)
        }
      })
    } catch (error) {
      await restoreFiles().catch(() => undefined)
      throw error
    }
    return {
      datasets: views,
      commit: async () => {
        await rm(batch, { recursive: true, force: true })
        for (const row of rows) await rm(this.workDir(row.id), { recursive: true, force: true })
      },
      rollback: async () => {
        datasets.transaction(() => {
          for (const row of rows) datasets.insert(row as never)
          for (const row of materialRows) materials.insert(row as never)
          for (const row of sliceRows) slices.insert(row as never)
        })
        await restoreFiles()
      },
    }
  }

  // ---- 素材 ----

  private materialView(row: MaterialRow): Material {
    return {
      id: row.id,
      datasetId: row.dataset_id,
      name: row.name,
      size: row.size,
      duration: row.duration,
      cleaned: row.cleaned === 1,
      createdAt: row.created_at,
    }
  }

  listMaterials(datasetId: number): Material[] {
    this.require(datasetId)
    return this.options.materials.find({ dataset_id: datasetId }).map((row) => this.materialView(row))
  }

  /** 素材文件，按编号排；只要给定编号的（清洗任务发起时定下的那批）。 */
  materialFiles(datasetId: number, ids?: number[]): Array<{ id: number; name: string; path: string }> {
    const wanted = ids ? new Set(ids) : null
    return this.options.materials
      .find({ dataset_id: datasetId }, { orderBy: 'id' })
      .filter((row) => !wanted || wanted.has(row.id))
      .map((row) => ({ id: row.id, name: row.name, path: this.abs(row.path) }))
  }

  /** 等着常规清洗的素材编号：没清洗过的，不含导入的。 */
  pendingMaterialIds(datasetId: number): number[] {
    return this.options.materials.find({ dataset_id: datasetId, cleaned: 0, imported: 0 }).map((row) => row.id)
  }

  /** 等着常规清洗的素材，带路径和时长；“不清洗，直接用”处理的就是这批。 */
  pendingMaterials(datasetId: number): Array<{ id: number; name: string; path: string; duration: number }> {
    return this.options.materials
      .find({ dataset_id: datasetId, cleaned: 0, imported: 0 }, { orderBy: 'id' })
      .map((row) => ({ id: row.id, name: row.name, path: this.abs(row.path), duration: row.duration }))
  }

  /** 把这批素材当新增处理一次：版本号第二段加 1。素材早已在库里，只记版本变化。 */
  bumpForUse(datasetId: number): void {
    this.bump(datasetId, bumpForAdd(this.require(datasetId).version))
  }

  /** 清洗的中间结果：每个任务一个目录，放在这个数据集的中间产物目录下。 */
  preprocessDir(datasetId: number, taskId: number): string {
    return join(this.workDir(datasetId), 'preprocess', String(taskId))
  }

  /**
   * 清掉这个数据集之前清洗任务的中间结果，只为腾地方：每个任务有自己的目录，留着也不会被新任务用到。
   * 刚取消的任务可能还在收尾、往里写，清不掉就算了。
   */
  async clearPreprocess(datasetId: number): Promise<void> {
    await rm(join(this.workDir(datasetId), 'preprocess'), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(
      () => undefined,
    )
  }

  findMaterial(id: number): MaterialRow | undefined {
    return this.options.materials.get(id)
  }

  // 把临时文件挪进数据集目录，返回要写进数据库的行（还没写）。
  private async placeMaterials(
    datasetId: number,
    inputs: MaterialInput[],
    imported = false,
  ): Promise<Array<Record<string, string | number>>> {
    await mkdir(join(this.dataDir(datasetId), 'materials'), { recursive: true })
    const placed: Array<Record<string, string | number>> = []
    try {
      for (const input of inputs) {
        const ext = extname(input.name).toLowerCase().replace(/[^.a-z0-9]/g, '')
        const relative = join(String(datasetId), 'materials', `${randomUUID()}${ext}`)
        await rename(input.file, this.abs(relative))
        placed.push({
          dataset_id: datasetId,
          name: input.name,
          path: relative,
          size: input.size,
          duration: input.duration,
          cleaned: 0,
          imported: imported ? 1 : 0,
          created_at: new Date().toISOString(),
        })
      }
    } catch (error) {
      for (const row of placed) await rm(this.abs(row.path as string), { force: true })
      throw error
    }
    return placed
  }

  private bump(datasetId: number, next: string): void {
    this.options.datasets.update(datasetId, { version: next, updated_at: new Date().toISOString() })
  }

  /** 新增素材：一次算一次变化，版本号第二段加 1。imported 是导入的已清洗音频，不走常规清洗。 */
  async addMaterials(datasetId: number, inputs: MaterialInput[], options: { imported?: boolean } = {}): Promise<Material[]> {
    const { datasets, materials } = this.options
    const dataset = datasets.get(datasetId)
    if (!dataset) throw datasetNotFound()
    const placed = await this.placeMaterials(datasetId, inputs, options.imported)
    try {
      const rows = datasets.transaction(() => {
        const inserted = placed.map((values) => materials.insert(values))
        this.bump(datasetId, bumpForAdd(dataset.version))
        return inserted
      })
      return rows.map((row) => this.materialView(row))
    } catch (error) {
      for (const row of placed) await rm(this.abs(row.path as string), { force: true })
      throw error
    }
  }

  /** 删除素材和它切出的切片，版本号第三段加 1。 */
  async removeMaterial(id: number): Promise<void> {
    const { datasets, materials, slices } = this.options
    const row = materials.get(id)
    if (!row) return
    const dataset = datasets.get(row.dataset_id)!
    const sliceRows = slices.find({ material_id: id })
    datasets.transaction(() => {
      slices.deleteWhere({ material_id: id })
      materials.delete(id)
      this.bump(dataset.id, bumpForRemove(dataset.version))
    })
    for (const slice of sliceRows) await rm(this.abs(slice.path), { force: true })
    await rm(this.abs(row.path), { force: true })
  }

  /** 整体更换：清空全部素材和切片，再放进新的，版本号第一段加 1、后两段归零。 */
  async replaceMaterials(datasetId: number, inputs: MaterialInput[]): Promise<Material[]> {
    const { datasets, materials, slices } = this.options
    const dataset = datasets.get(datasetId)
    if (!dataset) throw datasetNotFound()
    const oldMaterials = materials.find({ dataset_id: datasetId })
    const oldSlices = slices.find({ dataset_id: datasetId })
    const placed = await this.placeMaterials(datasetId, inputs)
    let rows: MaterialRow[]
    try {
      rows = datasets.transaction(() => {
        materials.deleteWhere({ dataset_id: datasetId })
        slices.deleteWhere({ dataset_id: datasetId })
        const inserted = placed.map((values) => materials.insert(values))
        this.bump(datasetId, bumpForReplace(dataset.version))
        // 旧的清洗中间产物对不上新素材了，引用它们的任务记录也不再有意义；“自带切片”也随之清零。
        datasets.update(datasetId, { task_id: null, presliced: 0 })
        return inserted
      })
    } catch (error) {
      for (const row of placed) await rm(this.abs(row.path as string), { force: true })
      throw error
    }
    for (const slice of oldSlices) await rm(this.abs(slice.path), { force: true })
    for (const material of oldMaterials) await rm(this.abs(material.path), { force: true })
    await rm(this.workDir(datasetId), { recursive: true, force: true })
    return rows.map((row) => this.materialView(row))
  }

  // ---- 切片 ----

  private hintsOf(row: SliceRow): SliceHint[] {
    return sliceHints({ duration: row.duration, text: row.text, peak: row.peak, rms: row.rms, clipped: row.clipped })
  }

  private sliceView(row: SliceRow): Slice {
    return {
      id: row.id,
      datasetId: row.dataset_id,
      materialId: row.material_id,
      index: row.idx,
      duration: row.duration,
      text: row.text,
      excluded: row.excluded === 1,
      reviewed: row.reviewed === 1,
      hints: this.hintsOf(row),
    }
  }

  listSlices(datasetId: number, query: SliceQuery): Paginated<Slice> {
    this.require(datasetId)
    let items = this.options.slices.find({ dataset_id: datasetId }, { orderBy: 'idx' }).map((row) => this.sliceView(row))
    if (query.excluded !== undefined) items = items.filter((item) => item.excluded === query.excluded)
    if (query.flagged !== undefined) items = items.filter((item) => item.hints.length > 0 === query.flagged)
    if (query.reviewed !== undefined) items = items.filter((item) => item.reviewed === query.reviewed)
    // 有问题又没剔除的排最前，其余保持原来的先后；分页在排好之后切。
    const rank = (item: Slice) => (item.hints.length > 0 && !item.excluded ? 0 : 1)
    items = items.sort((a, b) => rank(a) - rank(b) || a.index - b.index)
    const start = (query.page - 1) * query.size
    return { items: items.slice(start, start + query.size), page: query.page, size: query.size, total: items.length }
  }

  /** 没剔除又有质检提示的切片，按原来的先后。 */
  flaggedSlices(datasetId: number): Slice[] {
    this.require(datasetId)
    return this.options.slices
      .find({ dataset_id: datasetId, excluded: 0 }, { orderBy: 'idx' })
      .map((row) => this.sliceView(row))
      .filter((slice) => slice.hints.length > 0)
  }

  /** 没剔除、提示里有 text_empty 或 speech_rate 的切片，按原来的先后。 */
  recognizableSlices(datasetId: number): Slice[] {
    this.require(datasetId)
    return this.options.slices
      .find({ dataset_id: datasetId, excluded: 0 }, { orderBy: 'idx' })
      .map((row) => this.sliceView(row))
      .filter((slice) => needsRecognition(slice.hints))
  }

  /** 一键剔除有质检提示又没剔除的切片，返回剔除了几段。 */
  excludeFlagged(datasetId: number): number {
    const ids = this.flaggedSlices(datasetId).map((slice) => slice.id)
    if (ids.length) this.setExcluded(ids, true)
    return ids.length
  }

  findSlice(id: number): (Slice & { path: string }) | undefined {
    const row = this.options.slices.get(id)
    return row ? { ...this.sliceView(row), path: this.abs(row.path) } : undefined
  }

  /** 没剔除的切片，按先后排列。 */
  keptSlices(datasetId: number): Array<Slice & { path: string }> {
    return this.options.slices
      .find({ dataset_id: datasetId, excluded: 0 }, { orderBy: 'idx' })
      .map((row) => ({ ...this.sliceView(row), path: this.abs(row.path) }))
  }

  updateSlice(id: number, patch: { text?: string; excluded?: boolean }): Slice {
    const values: Record<string, string | number> = {}
    if (patch.text !== undefined) values.text = patch.text
    if (patch.excluded !== undefined) values.excluded = patch.excluded ? 1 : 0
    return this.sliceView(this.options.slices.update(id, values)!)
  }

  setExcluded(ids: number[], excluded: boolean): Slice[] {
    const { slices } = this.options
    return slices.transaction(() => ids.map((id) => this.sliceView(slices.update(id, { excluded: excluded ? 1 : 0 })!)))
  }

  /** 确认校对完成：把没校对的切片（含已剔除的）都标成已校对，返回标了几个。 */
  markAllReviewed(datasetId: number): number {
    const { slices } = this.options
    return slices.transaction(() => {
      const pending = slices.find({ dataset_id: datasetId, reviewed: 0 })
      for (const row of pending) slices.update(row.id, { reviewed: 1 })
      return pending.length
    })
  }

  /**
   * 训练前的快照：至少有一段没剔除的切片；默认要求全部校对，RVC 可选择不要求校对。
   * 记下版本号和切片编号，之后数据集怎么改都不影响它。
   */
  trainingSnapshot(characterId: number, options: { requireReviewed?: boolean } = {}): DatasetTrainingSnapshot {
    const dataset = this.getByCharacter(characterId)
    if (!dataset) throw datasetNotFound()
    const kept = this.keptSlices(dataset.id)
    if (!kept.length) {
      throw AppError.conflict('数据集里没有可以训练的切片', ErrorCodes.datasetNoSlices, { datasetId: dataset.id })
    }
    const unreviewed = options.requireReviewed === false ? 0 : kept.filter((slice) => !slice.reviewed).length
    if (unreviewed) {
      throw AppError.conflict(`还有 ${unreviewed} 段切片没有校对，确认校对完成后才能训练`, ErrorCodes.datasetNotReviewed, {
        unreviewed,
      })
    }
    // GSV 要文本；导入给变声用的切片没有文本，不能拿来训练 GSV。
    const empty = options.requireReviewed === false ? [] : kept.filter((slice) => !slice.text.trim()).map((slice) => slice.id)
    if (empty.length) {
      throw new AppError(422, ErrorCodes.sliceTextEmpty, `有 ${empty.length} 段切片的文本为空，补上文本或剔除后才能训练`, {
        sliceIds: empty,
      })
    }
    return { datasetId: dataset.id, version: dataset.version, sliceIds: kept.map((slice) => slice.id) }
  }

  /** 按快照里的切片编号取训练清单；有切片已经不在，说明数据集在训练开始后又改了。 */
  trainingEntries(datasetId: number, sliceIds: number[], language: Language): GsvTrainingEntry[] {
    const missing: number[] = []
    const entries: GsvTrainingEntry[] = []
    for (const id of sliceIds) {
      const slice = this.findSlice(id)
      if (!slice || slice.datasetId !== datasetId) missing.push(id)
      else entries.push({ audio: slice.path, text: slice.text, language })
    }
    if (missing.length) {
      throw AppError.conflict(
        `训练开始时用到的 ${missing.length} 段切片已经不在了（数据集后来改过），请重新发起训练`,
        ErrorCodes.datasetChanged,
        { sliceIds: missing.slice(0, 20) },
      )
    }
    return entries
  }

  /**
   * 清洗的最后一步做完后，把产出的音频收成新切片，接在已有切片之后：
   * 按文件名排先后，复制进数据集目录，量好时长和音量；文本按文件名取。
   * 文件名开头的编号是素材编号；不在 materialIds 里的（素材已经没了）不收。
   * 收下之后这批素材标为已清洗；一段切片都没收到就什么都不标，返回 0。
   * 默认都是没校对的；导入给变声用的音频直接算已校对（reviewed）。
   */
  async appendSlices(
    datasetId: number,
    dirs: string | string[],
    texts: Record<string, string>,
    materialIds: number[],
    options: { reviewed?: boolean } = {},
  ): Promise<number> {
    const { slices, materials } = this.options
    const wanted = new Set(materialIds.filter((id) => materials.get(id)?.dataset_id === datasetId))
    const files = [dirs].flat()
      .flatMap((dir) => readdirSync(dir).filter((name) => !name.startsWith('.')).map((name) => ({ name, dir })))
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    const target = join(this.dataDir(datasetId), 'slices')
    await mkdir(target, { recursive: true })

    // 先量好，再一次写库：量的时候出错，库里什么都没动。
    const found: Array<{ name: string; source: string; materialId: number; stats: NonNullable<ReturnType<typeof readWavStats>> }> = []
    for (const { name, dir } of files) {
      const materialId = materialIdOf(name)
      if (materialId === null || !wanted.has(materialId)) continue
      const source = join(dir, name)
      const stats = readWavStats(await readFile(source))
      if (!stats || stats.duration <= 0) continue
      found.push({ name, source, materialId, stats })
    }
    if (!found.length) return 0

    const last = slices.find({ dataset_id: datasetId }, { orderBy: 'idx', direction: 'desc' })[0]
    let index = last?.idx ?? 0
    const inserted = slices.transaction(() =>
      found.map((item) =>
        slices.insert({
          dataset_id: datasetId,
          material_id: item.materialId,
          idx: ++index,
          path: '',
          duration: Number(item.stats.duration.toFixed(3)),
          text: (texts[item.name] ?? '').trim(),
          excluded: 0,
          reviewed: options.reviewed ? 1 : 0,
          peak: item.stats.peak,
          rms: item.stats.rms,
          clipped: item.stats.clipped,
        }),
      ),
    )
    try {
      for (const [position, row] of inserted.entries()) {
        // 文件名用切片编号：GSV 按文件名存特征，编号保证不重名。
        const relative = join(String(datasetId), 'slices', `${row.id}.wav`)
        await copyFile(found[position]!.source, this.abs(relative))
        slices.update(row.id, { path: relative })
      }
    } catch (error) {
      // 复制到一半出错：已经写的记录和文件都撤掉，让这次清洗整体重来。
      slices.transaction(() => {
        for (const row of inserted) slices.delete(row.id)
      })
      for (const row of inserted) await rm(join(target, `${row.id}.wav`), { force: true })
      throw error
    }
    materials.transaction(() => {
      for (const id of wanted) materials.update(id, { cleaned: 1 })
    })
    return inserted.length
  }
}
