// 配音工程的存取：数据库加用户数据目录下的文件，不含 HTTP。
// 一个工程一个目录：material.* 原材料（视频或音频，文稿没有）、lines/<句>-<版本>.wav 每句每次合成出的音频、exports/<编号>/ 导出结果；
// 变声配音另有 track.wav（抽出的音轨，识别和变声共用）和 converted.wav（整条音轨变声的结果，各句从它切出来）。
// 每句留最近几版合成的音频（生成历史），台词行上记着当前选中的那一版；文稿工程的句子时间由这里依次排。
// 数据库里存相对位置，数据目录搬家也不会断；写入先落 .tmp 再改名，删除先挪进 .trash。
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  MAX_LINE_VERSIONS,
  dubbingLineStates,
  dubbingMaterialFacts,
  voiceCategoryLabels,
  voiceCategoryOfScope,
  type DubbingDetail,
  type DubbingExport,
  type DubbingExportFile,
  type DubbingExportKind,
  type DubbingKind,
  type DubbingLine,
  type DubbingLineState,
  type DubbingLineVersion,
  type DubbingMaterial,
  type DubbingProject,
  type DubbingStats,
  type DubbingTimelineEntry,
  type Language,
  type Paginated,
  type ParsedDubbingLine,
  type TableHandle,
  type TaskStatus,
  type DubbingConversionResult,
  type VoiceCategory,
  type VoiceCheckLine,
  type VoiceConversionSettings,
  type VoiceSourceScope,
} from '@cyrano/shared'
import { estimateDuration, layoutSequential } from './layout'
import { resolveLineState, markOverlaps, staleLabel } from './state'

export interface DubbingRow extends Record<string, unknown> {
  id: number
  title: string
  kind: string
  character_id: number
  model_id: number | null
  reference_id: number | null
  video_path: string
  video_name: string
  duration: number
  has_audio: number
  /** 材料：video-voice、video-subtitle、audio、script。video_path 放材料文件，文稿没有时为空串。 */
  material: string
  /** 台词语言。 */
  language: string
  /** 工程默认怎么出声：convert、tts；null 按材料。 */
  default_voice: string | null
  /** TTS 语速倍数；null 为原速。 */
  speed: number | null
  /** 变声配音：整条音轨变声用的模型和变调（null 为自动）。 */
  conversion_model_id: number | null
  pitch_shift: number | null
  /** 变声设置的修订号：换模型或变调就加 1。 */
  conversion_rev: number
  /** 变好的整条音轨，以及它是按哪一版设置变的；没变过为 null。 */
  converted_path: string | null
  converted_rev: number | null
  conv_pitch_shift: number | null
  conv_suggested: number | null
  conv_input_median: number | null
  conv_model_median: number | null
  created_at: string
  updated_at: string
}

export interface LineRow extends Record<string, unknown> {
  id: number
  dubbing_id: number
  idx: number
  start_time: number
  end_time: number
  text: string
  voice: string | null
  model_id: number | null
  reference_id: number | null
  audio: string | null
  audio_duration: number | null
  synth_source: string | null
  synth_text: string | null
  synth_model_id: number | null
  synth_reference_id: number | null
  /** 合成它的声音来源是不是整条音轨变声的那一类。 */
  synth_track: number
  /** 当前选中的生成版本。 */
  version_id: number | null
  /** 旧版本记“正在等所属任务合成”的列，已不再读写（表结构只能往后加，列留着）。合成中改由任务推出。 */
  busy: number
  /** 最近一次把这一句排进去的合成任务。 */
  task_id: number
  error: string | null
  created_at: string
  updated_at: string
}

/** 一句的一个生成版本：每次合成出的音频和当时的快照。 */
export interface VersionRow extends Record<string, unknown> {
  id: number
  dubbing_id: number
  line_id: number
  audio: string
  audio_duration: number
  source: string
  text: string
  model_id: number | null
  reference_id: number | null
  track: number
  created_at: string
}

export interface ExportRow extends Record<string, unknown> {
  id: number
  dubbing_id: number
  task_id: number
  original_volume: number
  allow_incomplete: number
  video_path: string | null
  audio_path: string | null
  subtitle_path: string | null
  video_size: number
  audio_size: number
  subtitle_size: number
  created_at: string
}

export const dubbingSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  character_id INTEGER NOT NULL,
  model_id INTEGER,
  reference_id INTEGER,
  video_path TEXT NOT NULL,
  video_name TEXT NOT NULL,
  duration REAL NOT NULL,
  has_audio INTEGER NOT NULL DEFAULT 1,
  material TEXT NOT NULL DEFAULT 'video-subtitle',
  language TEXT NOT NULL DEFAULT 'zh',
  default_voice TEXT,
  speed REAL,
  conversion_model_id INTEGER,
  pitch_shift INTEGER,
  conversion_rev INTEGER NOT NULL DEFAULT 0,
  converted_path TEXT,
  converted_rev INTEGER,
  conv_pitch_shift INTEGER,
  conv_suggested INTEGER,
  conv_input_median REAL,
  conv_model_median REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL`

export const lineSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dubbing_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  start_time REAL NOT NULL,
  end_time REAL NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  voice TEXT,
  model_id INTEGER,
  reference_id INTEGER,
  audio TEXT,
  audio_duration REAL,
  synth_source TEXT,
  synth_text TEXT,
  synth_model_id INTEGER,
  synth_reference_id INTEGER,
  synth_track INTEGER NOT NULL DEFAULT 0,
  version_id INTEGER,
  busy INTEGER NOT NULL DEFAULT 0,
  task_id INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL`

export const versionSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dubbing_id INTEGER NOT NULL,
  line_id INTEGER NOT NULL,
  audio TEXT NOT NULL,
  audio_duration REAL NOT NULL,
  source TEXT NOT NULL,
  text TEXT NOT NULL,
  model_id INTEGER,
  reference_id INTEGER,
  track INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`

export const exportSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dubbing_id INTEGER NOT NULL,
  task_id INTEGER NOT NULL DEFAULT 0,
  original_volume REAL NOT NULL DEFAULT 1,
  allow_incomplete INTEGER NOT NULL DEFAULT 0,
  video_path TEXT,
  audio_path TEXT,
  subtitle_path TEXT,
  video_size INTEGER NOT NULL DEFAULT 0,
  audio_size INTEGER NOT NULL DEFAULT 0,
  subtitle_size INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`

export interface VoiceSourceResolved {
  id: string
  title: string
  available: boolean
  /** 插件没启用时不知道，为 null。 */
  scope: VoiceSourceScope | null
}

export interface DubbingStoreOptions {
  /** <数据目录>/dubbings */
  root: string
  dubbings: TableHandle<DubbingRow>
  lines: TableHandle<LineRow>
  versions: TableHandle<VersionRow>
  exports: TableHandle<ExportRow>
  taskStatus(taskId: number): TaskStatus | undefined
  /** 工程里正在合成中的句子：由进行中的合成任务的参数和进展推出，见 state.ts 的 synthesizingLines。 */
  synthesizingLines(dubbingId: number): ReadonlySet<number>
  /** 这一类出声方式默认用的声音来源：变声是第一个整条音轨变声的，TTS 是第一个逐句合成的；没有时返回 null。 */
  defaultVoiceSource(category: 'convert' | 'tts'): string | null
  /** 工程现在正在排队或运行的任务（合成、识别或导出）。 */
  activeTaskId(dubbingId: number): number | null
  /** 按编号找声音来源；插件关掉后找不到。 */
  voiceSource(id: string): VoiceSourceResolved | undefined
  /** 问声音来源这一句能不能合成；不能时返回原因。 */
  checkVoice(source: string, line: VoiceCheckLine): string | null
}

export interface CreateProjectInput {
  title: string
  material: DubbingMaterial
  characterId: number
  language: Language
  /** 已落在临时目录的材料文件；文稿没有。 */
  videoFile: string | null
  videoName: string
  duration: number
  hasAudio: boolean
  modelId: number | null
  referenceId: number | null
  conversionModelId: number | null
}

export interface UpdateProjectInput {
  title?: string
  characterId?: number
  defaultVoice?: 'convert' | 'tts' | null
  speed?: number | null
  modelId?: number | null
  referenceId?: number | null
  conversionModelId?: number | null
  pitchShift?: number | null
}

export interface UpdateLineInput {
  start?: number
  end?: number
  text?: string
  voice?: string | null
  modelId?: number | null
  referenceId?: number | null
}

const ALL = { limit: Number.MAX_SAFE_INTEGER, offset: 0 }
const now = () => new Date().toISOString()
const round = (value: number) => Math.round(value * 1000) / 1000

/** 一句在算状态和重叠时的中间样子。 */
interface PendingLine {
  row: LineRow
  view: DubbingLine
  effectiveDuration: number | null
}

export class DubbingStore {
  constructor(private readonly options: DubbingStoreOptions) {}

  /** 临时文件放这里：上传的视频先落在这里，再改名进工程目录。 */
  get tmp(): string {
    return join(this.options.root, '.tmp')
  }
  private get tmpDir(): string {
    return this.tmp
  }
  private get trashDir(): string {
    return join(this.options.root, '.trash')
  }
  private projectDir(id: number): string {
    return join(this.options.root, String(id))
  }
  private abs(dubbingId: number, relative: string): string {
    return join(this.projectDir(dubbingId), relative)
  }

  /** 启动时清掉上次留下的临时文件和回收目录，再清掉没有记录对应的目录和文件。 */
  async init(): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true })
    await rm(this.trashDir, { recursive: true, force: true })
    await mkdir(this.options.root, { recursive: true })
    const { dubbings, lines, exports } = this.options
    const alive = new Set(dubbings.list(ALL).map((row) => row.id))
    for (const name of readdirSync(this.options.root)) {
      if (!/^\d+$/.test(name)) continue
      if (!alive.has(Number(name))) await rm(join(this.options.root, name), { recursive: true, force: true })
    }
    for (const id of alive) {
      const lineRows = lines.find({ dubbing_id: id })
      const audioNames = new Set(lineRows.filter((row) => row.audio).map((row) => row.audio!.split('/').pop()!))
      for (const version of this.options.versions.find({ dubbing_id: id })) audioNames.add(version.audio.split('/').pop()!)
      const dir = join(this.projectDir(id), 'lines')
      if (existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          if (!audioNames.has(name)) await rm(join(dir, name), { force: true })
        }
      }
      const exportIds = new Set(exports.find({ dubbing_id: id }).map((row) => row.id))
      const exportDir = join(this.projectDir(id), 'exports')
      if (existsSync(exportDir)) {
        for (const name of readdirSync(exportDir)) {
          if (/^\d+$/.test(name) && !exportIds.has(Number(name))) {
            await rm(join(exportDir, name), { recursive: true, force: true })
          }
        }
      }
    }
  }

  // ---- 工程 ----

  listProjects(): DubbingProject[] {
    return this.options.dubbings
      .list({ ...ALL, orderBy: 'id', direction: 'desc' })
      .map((row) => this.projectView(row))
  }

  getProject(id: number): DubbingProject | undefined {
    const row = this.options.dubbings.get(id)
    return row ? this.projectView(row) : undefined
  }

  getDetail(id: number): DubbingDetail | undefined {
    const row = this.options.dubbings.get(id)
    if (!row) return undefined
    const project = this.projectView(row)
    return { ...project, timeline: this.timeline(row) }
  }

  requireProject(id: number): DubbingRow {
    const row = this.options.dubbings.get(id)
    if (!row) throw new Error(`配音工程 ${id} 不存在`)
    return row
  }

  findProject(id: number): DubbingRow | undefined {
    return this.options.dubbings.get(id)
  }

  async createProject(input: CreateProjectInput): Promise<DubbingProject> {
    const time = now()
    const facts = dubbingMaterialFacts[input.material]
    const ext = input.videoFile ? extname(input.videoFile).toLowerCase().replace(/[^.a-z0-9]/g, '') : ''
    const row = this.options.dubbings.insert({
      title: input.title,
      kind: facts.kind,
      material: input.material,
      language: input.language,
      default_voice: null,
      speed: null,
      character_id: input.characterId,
      model_id: input.modelId,
      reference_id: input.referenceId,
      video_path: input.videoFile ? `material${ext || '.mp4'}` : '',
      video_name: input.videoName,
      duration: round(input.duration),
      has_audio: input.hasAudio ? 1 : 0,
      conversion_model_id: input.conversionModelId,
      pitch_shift: null,
      conversion_rev: 0,
      converted_path: null,
      converted_rev: null,
      conv_pitch_shift: null,
      conv_suggested: null,
      conv_input_median: null,
      conv_model_median: null,
      created_at: time,
      updated_at: time,
    })
    try {
      await mkdir(this.projectDir(row.id), { recursive: true })
      if (input.videoFile) await rename(input.videoFile, this.abs(row.id, row.video_path))
      return this.projectView(row)
    } catch (error) {
      this.options.dubbings.delete(row.id)
      await rm(this.projectDir(row.id), { recursive: true, force: true })
      throw error
    }
  }

  updateProject(id: number, patch: UpdateProjectInput): DubbingProject {
    const current = this.requireProject(id)
    const values: Record<string, string | number | null> = { updated_at: now() }
    if (patch.title !== undefined) values.title = patch.title
    if (patch.characterId !== undefined) values.character_id = patch.characterId
    if (patch.defaultVoice !== undefined) values.default_voice = patch.defaultVoice
    if (patch.speed !== undefined) values.speed = patch.speed
    if (patch.modelId !== undefined) values.model_id = patch.modelId
    if (patch.referenceId !== undefined) values.reference_id = patch.referenceId
    // 换了变声的模型或变调，以前变好的整条音轨就不再对应现在的设置：修订号加 1，各句随之过期。
    let conversionChanged = false
    if (patch.conversionModelId !== undefined) {
      values.conversion_model_id = patch.conversionModelId
      conversionChanged ||= patch.conversionModelId !== current.conversion_model_id
    }
    if (patch.pitchShift !== undefined) {
      values.pitch_shift = patch.pitchShift
      conversionChanged ||= patch.pitchShift !== current.pitch_shift
    }
    if (conversionChanged) values.conversion_rev = current.conversion_rev + 1
    // 换了角色：各句自己选的模型和参考音频属于旧角色，一并清空，改跟随新角色的默认。
    const row = this.options.dubbings.transaction(() => {
      if (patch.characterId !== undefined && patch.characterId !== current.character_id) {
        for (const line of this.options.lines.find({ dubbing_id: id })) {
          if (line.model_id !== null || line.reference_id !== null) {
            this.options.lines.update(line.id, { model_id: null, reference_id: null })
          }
        }
      }
      return this.options.dubbings.update(id, values)
    })
    if (!row) throw new Error(`配音工程 ${id} 不存在`)
    return this.projectView(row)
  }

  async removeProject(id: number): Promise<void> {
    this.requireProject(id)
    const dir = this.projectDir(id)
    const trashed = join(this.trashDir, randomUUID())
    const moved = existsSync(dir)
    if (moved) {
      await mkdir(this.trashDir, { recursive: true })
      await rename(dir, trashed)
    }
    try {
      this.options.dubbings.transaction(() => {
        this.options.lines.deleteWhere({ dubbing_id: id })
        this.options.versions.deleteWhere({ dubbing_id: id })
        this.options.exports.deleteWhere({ dubbing_id: id })
        this.options.dubbings.delete(id)
      })
    } catch (error) {
      if (moved) await rename(trashed, dir)
      throw error
    }
    try {
      await rm(trashed, { recursive: true, force: true })
    } catch {
      // 删文件失败不影响数据库里的删除结果。
    }
  }

  touchProject(id: number): void {
    this.options.dubbings.update(id, { updated_at: now() })
  }

  videoPath(id: number): string {
    const row = this.requireProject(id)
    return this.abs(id, row.video_path)
  }

  hasAudio(id: number): boolean {
    return this.requireProject(id).has_audio === 1
  }

  // ---- 台词 ----

  /**
   * 这一句实际用的模型和参考音频。
   * 整条音轨变声的来源只看工程的变声设置：模型是工程的变声模型，参考音频一栏放设置的修订号（页面上不显示）。
   */
  private effective(
    row: LineRow,
    project: DubbingRow,
    scope: VoiceSourceScope,
  ): { modelId: number | null; referenceId: number | null; stateReferenceId: number | null } {
    if (scope === 'track') {
      return { modelId: project.conversion_model_id, referenceId: null, stateReferenceId: project.conversion_rev }
    }
    const referenceId = row.reference_id ?? project.reference_id
    return { modelId: row.model_id ?? project.model_id, referenceId, stateReferenceId: referenceId }
  }

  /** 工程默认怎么出声：设过的用设的，没设按材料。 */
  defaultVoiceOf(project: DubbingRow): 'convert' | 'tts' {
    if (project.default_voice === 'convert' || project.default_voice === 'tts') return project.default_voice
    return dubbingMaterialFacts[project.material as DubbingMaterial].defaultVoice
  }

  private sourceOf(row: LineRow, project: DubbingRow): VoiceSourceResolved | null {
    if (row.voice === 'silent') return { id: 'silent', title: '静音', available: true, scope: null }
    const chosen = row.voice ?? this.options.defaultVoiceSource(this.defaultVoiceOf(project))
    if (!chosen) return null
    const info = this.options.voiceSource(chosen)
    return info ?? { id: chosen, title: chosen, available: false, scope: null }
  }

  /** 整条音轨变声要的设置，连同按现在的设置变好、还留着的音轨。 */
  conversionSettings(project: DubbingRow): VoiceConversionSettings {
    const path = project.converted_path ? this.abs(project.id, project.converted_path) : null
    const current = path !== null && project.converted_rev === project.conversion_rev && existsSync(path)
    return {
      modelId: project.conversion_model_id,
      pitchShift: project.pitch_shift,
      revision: project.conversion_rev,
      convertedTrack: current ? path : null,
    }
  }

  /** 抽出的音轨放哪：16 kHz 单声道 WAV，识别和变声共用。 */
  trackPath(id: number): string {
    return this.abs(id, 'track.wav')
  }

  /** 存下整条音轨变声的结果；移走 file，返回留下的路径。 */
  async saveConverted(id: number, file: string, result: DubbingConversionResult, revision: number): Promise<string> {
    const relative = 'converted.wav'
    const target = this.abs(id, relative)
    await mkdir(this.projectDir(id), { recursive: true })
    try {
      await rename(file, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await copyFile(file, target)
      await rm(file, { force: true })
    }
    this.options.dubbings.update(id, {
      converted_path: relative,
      converted_rev: revision,
      conv_pitch_shift: result.pitchShift,
      conv_suggested: result.suggestedPitchShift,
      conv_input_median: result.inputPitchMedian,
      conv_model_median: result.modelPitchMedian,
      updated_at: now(),
    })
    return target
  }

  private pendingLines(project: DubbingRow, ignoreTasks = false): PendingLine[] {
    const synthesizing = ignoreTasks ? new Set<number>() : this.options.synthesizingLines(project.id)
    const rows = this.options.lines.find({ dubbing_id: project.id }, { orderBy: 'start_time', direction: 'asc' })
    // 同一开始时间按先后排；SQL 只能按一列，这里再排一次。
    rows.sort((a, b) => a.start_time - b.start_time || a.idx - b.idx)
    const versionCounts = new Map<number, number>()
    for (const version of this.options.versions.find({ dubbing_id: project.id })) {
      versionCounts.set(version.line_id, (versionCounts.get(version.line_id) ?? 0) + 1)
    }
    const isScript = project.material === 'script'
    return rows.map((row) => {
      const audioPath = row.audio ? this.abs(project.id, row.audio) : null
      const audioThere = audioPath !== null && existsSync(audioPath)
      const source = this.sourceOf(row, project)
      // 来源的插件关掉后不知道它是哪一类，按合成时记下的算，已经生成的音频照常可以导出。
      const scope: VoiceSourceScope = source?.scope ?? (row.synth_track === 1 ? 'track' : 'line')
      const effective = this.effective(row, project, scope)
      const checkReason =
        source && source.available && source.id !== 'silent'
          ? this.options.checkVoice(source.id, {
              id: row.id,
              characterId: project.character_id,
              text: row.text,
              modelId: effective.modelId,
              referenceId: scope === 'track' ? effective.stateReferenceId : effective.referenceId,
            })
          : null
      const synthesizeReason = !source
        ? '没有可用的声音来源插件'
        : !source.available
          ? `声音来源 ${source.title} 的插件没有启用，不能重新合成`
          : checkReason
      const synthesizable = source !== null && source.available && source.id !== 'silent' && checkReason === null
      const state = resolveLineState({
        voice: row.voice,
        sourceId: source?.id ?? null,
        hasAudio: audioThere,
        audioMissing: row.audio !== null && !audioThere,
        audioDuration: audioThere ? row.audio_duration : null,
        // 整条音轨变声的句子不看文字：改字幕不会让变好的声音过期。
        text: scope === 'track' ? (row.synth_text ?? row.text) : row.text,
        synthText: row.synth_text,
        synthSource: row.synth_source,
        synthModelId: row.synth_model_id,
        synthReferenceId: row.synth_reference_id,
        modelId: effective.modelId,
        referenceId: effective.stateReferenceId,
        // 只有还在等任务合成的句子才是合成中；已经合成好的马上可以导出、试听。
        taskActive: synthesizing.has(row.id),
        synthesizeReason,
        track: scope === 'track',
      })
      const category = this.categoryOf(source, scope)
      const selectedCategory: VoiceCategory | null =
        row.voice === null ? null : row.voice === 'silent' ? 'silent' : (category as VoiceCategory | null)
      const staleReasons = state.staleReasons ?? []
      const view: DubbingLine = {
        id: row.id,
        dubbingId: row.dubbing_id,
        index: row.idx,
        start: row.start_time,
        end: row.end_time,
        estimated: false,
        text: row.text,
        voice: row.voice,
        voiceCategory: selectedCategory,
        category,
        categoryLabel: category ? voiceCategoryLabels[category] : null,
        voiceSource: source?.id ?? null,
        voiceSourceTitle: source?.title ?? null,
        modelId: row.model_id,
        referenceId: row.reference_id,
        effectiveModelId: effective.modelId,
        effectiveReferenceId: effective.referenceId,
        state: state.state,
        staleReasons,
        staleLabel: staleLabel(staleReasons),
        synthesizable,
        needsRegenerate:
          synthesizable && (state.state === 'pending' || state.state === 'stale' || state.state === 'missing'),
        versionId: row.version_id,
        versionCount: versionCounts.get(row.id) ?? 0,
        audioDuration: audioThere ? row.audio_duration : null,
        overlap: false,
        unavailableReason: state.state === 'stale' ? synthesizeReason : state.reason,
        warning: this.shortWarning(row, scope, audioThere, state.state),
        taskId: row.task_id || null,
        error: row.error,
        updatedAt: row.updated_at,
      }
      // 文稿里没生成过（或静音）的句子，时间是按文字估的。
      if (isScript) view.estimated = !audioThere || row.voice === 'silent'
      return { row, view, effectiveDuration: audioThere ? row.audio_duration : null }
    })
  }

  /**
   * 生成好了、但比按字数估的短很多时的提示：多半是没念完（例如句首是英文字母的日语）。
   * 只看逐句合成的句子；估出来的时长太短的句子不提示，免得把正常的短句说成没念完。
   */
  private shortWarning(row: LineRow, scope: VoiceSourceScope, audioThere: boolean, state: DubbingLineState): string | null {
    if (!audioThere || scope !== 'line' || state !== 'ready') return null
    const estimated = estimateDuration(row.text)
    if (estimated < 1.5 || row.audio_duration === null) return null
    return row.audio_duration < estimated * 0.5 ? '生成的音频比按字数估的短很多，可能没念完；试听一下，念错就改一下文字再生成。' : null
  }

  /** 这一句实际的出声方式：看来源是哪一类；来源插件关了就按合成时记下的。 */
  private categoryOf(source: VoiceSourceResolved | null, scope: VoiceSourceScope): VoiceCategory | null {
    if (!source) return null
    if (source.id === 'silent') return 'silent'
    return voiceCategoryOfScope(scope)
  }

  private withOverlaps(pending: PendingLine[]): DubbingLine[] {
    const overlaps = markOverlaps(
      pending.map(({ row, effectiveDuration }) => ({
        id: row.id,
        index: row.idx,
        start: row.start_time,
        end: row.end_time,
        audioDuration: effectiveDuration,
      })),
    )
    return pending.map(({ view }) => ({ ...view, overlap: overlaps.get(view.id) ?? false }))
  }

  /**
   * 工程的全部台词。ignoreTasks 为真时不看合成任务，算出“没有任务在做时”的状态：
   * 合成任务自己用它判断哪些句子已经就绪。
   */
  allLines(project: DubbingRow, options: { ignoreTasks?: boolean } = {}): DubbingLine[] {
    return this.withOverlaps(this.pendingLines(project, options.ignoreTasks))
  }

  listLines(id: number, page: number, size: number): Paginated<DubbingLine> {
    const lines = this.allLines(this.requireProject(id))
    const start = (page - 1) * size
    return { items: lines.slice(start, start + size), page, size, total: lines.length }
  }

  findLine(id: number): { row: LineRow; project: DubbingRow } | undefined {
    const row = this.options.lines.get(id)
    if (!row) return undefined
    const project = this.options.dubbings.get(row.dubbing_id)
    return project ? { row, project } : undefined
  }

  lineView(row: LineRow): DubbingLine {
    const project = this.requireProject(row.dubbing_id)
    return this.allLines(project).find((line) => line.id === row.id)!
  }

  /** 文稿工程：按先后顺序重新依次排时间，并把总时长记到工程上。别的工程什么也不做。 */
  private relayout(projectId: number): void {
    const project = this.options.dubbings.get(projectId)
    if (!project || project.material !== 'script') return
    const rows = this.options.lines.find({ dubbing_id: projectId })
    rows.sort((a, b) => a.idx - b.idx)
    const placed = layoutSequential(
      rows.map((row) => ({
        id: row.id,
        audioDuration: row.audio ? row.audio_duration : null,
        text: row.text,
        silent: row.voice === 'silent',
      })),
    )
    this.options.lines.transaction(() => {
      for (const [index, item] of placed.entries()) {
        const row = rows[index]!
        if (row.start_time !== item.start || row.end_time !== item.end) {
          this.options.lines.update(row.id, { start_time: item.start, end_time: item.end })
        }
      }
      const total = placed.length ? placed[placed.length - 1]!.end : 0
      if (total !== project.duration) this.options.dubbings.update(projectId, { duration: total })
    })
  }

  /** 整表替换：旧台词、旧版本和旧音频一起作废。 */
  async replaceLines(
    project: DubbingRow,
    parsed: ParsedDubbingLine[],
    skipped: number,
  ): Promise<{ imported: number; skipped: number }> {
    const time = now()
    this.options.lines.transaction(() => {
      this.options.lines.deleteWhere({ dubbing_id: project.id })
      this.options.versions.deleteWhere({ dubbing_id: project.id })
      parsed.forEach((line, index) => {
        this.options.lines.insert({
          dubbing_id: project.id,
          idx: index,
          start_time: round(line.start),
          end_time: round(line.end),
          text: line.text,
          voice: null,
          model_id: null,
          reference_id: null,
          audio: null,
          audio_duration: null,
          synth_source: null,
          synth_text: null,
          synth_model_id: null,
          synth_reference_id: null,
          synth_track: 0,
          version_id: null,
          busy: 0,
          task_id: 0,
          error: null,
          created_at: time,
          updated_at: time,
        })
      })
    })
    await rm(join(this.projectDir(project.id), 'lines'), { recursive: true, force: true })
    this.relayout(project.id)
    this.touchProject(project.id)
    return { imported: parsed.length, skipped }
  }

  updateLine(row: LineRow, patch: UpdateLineInput): LineRow {
    const values: Record<string, string | number | null> = { updated_at: now() }
    let start = row.start_time
    let end = row.end_time
    if (patch.start !== undefined) start = round(patch.start)
    if (patch.end !== undefined) end = round(patch.end)
    else if (patch.start !== undefined) end = round(start + (row.end_time - row.start_time))
    if (end <= start + 0.0005) throw new Error('结束时间必须大于开始时间')
    values.start_time = round(start)
    values.end_time = round(end)
    if (patch.text !== undefined) values.text = patch.text
    if (patch.voice !== undefined) values.voice = patch.voice
    if (patch.modelId !== undefined) values.model_id = patch.modelId
    if (patch.referenceId !== undefined) values.reference_id = patch.referenceId
    const updated = this.options.lines.update(row.id, values)
    if (!updated) throw new Error(`台词 ${row.id} 不存在`)
    this.relayout(row.dubbing_id)
    this.touchProject(row.dubbing_id)
    return this.options.lines.get(row.id) ?? updated
  }

  /** 这些句子排进了任务：记下任务编号，之前的出错原因清掉。合成中与否由任务推出，这里不记。 */
  setLineTask(ids: number[], taskId: number): void {
    this.options.lines.transaction(() => {
      for (const id of ids) {
        this.options.lines.update(id, { task_id: taskId, error: null, updated_at: now() })
      }
    })
  }

  /** 重新开跑（例如重试）时，要做的句子上次的出错原因清掉。 */
  clearLineErrors(ids: number[]): void {
    this.options.lines.transaction(() => {
      for (const id of ids) this.options.lines.update(id, { error: null, updated_at: now() })
    })
  }

  /**
   * 存一句合成出的音频，成为这一句的一个新版本并自动选中；每句只留最近 MAX_LINE_VERSIONS 版。
   * 先写临时文件再改名，写一半不会留下坏音频。
   */
  async saveLineAudio(
    row: LineRow,
    audio: Buffer,
    duration: number,
    snapshot: { source: string; text: string; modelId: number | null; referenceId: number | null; track?: boolean },
  ): Promise<void> {
    await mkdir(this.tmpDir, { recursive: true })
    await mkdir(this.abs(row.dubbing_id, 'lines'), { recursive: true })
    const tmp = join(this.tmpDir, `${randomUUID()}.wav`)
    await writeFile(tmp, audio)
    const version = this.options.versions.insert({
      dubbing_id: row.dubbing_id,
      line_id: row.id,
      audio: '',
      audio_duration: round(duration),
      source: snapshot.source,
      text: snapshot.text,
      model_id: snapshot.modelId,
      reference_id: snapshot.referenceId,
      track: snapshot.track ? 1 : 0,
      created_at: now(),
    })
    const relative = join('lines', `${row.id}-${version.id}.wav`)
    try {
      await rename(tmp, this.abs(row.dubbing_id, relative))
    } catch (error) {
      this.options.versions.delete(version.id)
      await rm(tmp, { force: true })
      throw error
    }
    this.options.versions.update(version.id, { audio: relative })
    this.options.lines.update(row.id, {
      audio: relative,
      audio_duration: round(duration),
      synth_source: snapshot.source,
      synth_text: snapshot.text,
      synth_model_id: snapshot.modelId,
      synth_reference_id: snapshot.referenceId,
      synth_track: snapshot.track ? 1 : 0,
      version_id: version.id,
      error: null,
      updated_at: now(),
    })
    await this.trimVersions(row)
    this.relayout(row.dubbing_id)
    this.touchProject(row.dubbing_id)
  }

  /** 超出上限的旧版本连文件一起删；选中的那一版不删。 */
  private async trimVersions(row: LineRow): Promise<void> {
    const versions = this.options.versions.find({ line_id: row.id }, { orderBy: 'id', direction: 'desc' })
    const selected = this.options.lines.get(row.id)?.version_id ?? null
    for (const old of versions.slice(MAX_LINE_VERSIONS)) {
      if (old.id === selected) continue
      this.options.versions.delete(old.id)
      await rm(this.abs(row.dubbing_id, old.audio), { force: true })
    }
  }

  failLine(row: LineRow, message: string): void {
    this.options.lines.update(row.id, { error: message, updated_at: now() })
  }

  async readLineAudio(row: LineRow): Promise<Buffer | null> {
    if (!row.audio) return null
    try {
      return await readFile(this.abs(row.dubbing_id, row.audio))
    } catch {
      return null
    }
  }

  // ---- 生成历史 ----

  findVersion(id: number): VersionRow | undefined {
    return this.options.versions.get(id)
  }

  /** 这一句的全部版本，从新到旧。 */
  listVersions(row: LineRow): DubbingLineVersion[] {
    const project = this.requireProject(row.dubbing_id)
    const line = this.lineView(row)
    const effective = this.effectiveSnapshot(row, project)
    return this.options.versions
      .find({ line_id: row.id }, { orderBy: 'id', direction: 'desc' })
      .map((version) => {
        const category: VoiceCategory = version.track === 1 ? 'convert' : 'tts'
        return {
          id: version.id,
          lineId: row.id,
          createdAt: version.created_at,
          audioDuration: version.audio_duration,
          text: version.text,
          category,
          categoryLabel: voiceCategoryLabels[category],
          modelId: version.model_id,
          referenceId: version.track === 1 ? null : version.reference_id,
          selected: version.id === row.version_id,
          matchesCurrent:
            version.source === effective.source &&
            version.model_id === effective.modelId &&
            version.reference_id === effective.referenceId &&
            (version.track === 1 || version.text === line.text),
        }
      })
  }

  /** 这一句现在按设置会用的来源、模型、参考音频，用来判断某一版是不是还对得上。 */
  private effectiveSnapshot(row: LineRow, project: DubbingRow): { source: string | null; modelId: number | null; referenceId: number | null } {
    const source = this.sourceOf(row, project)
    const scope: VoiceSourceScope = source?.scope ?? (row.synth_track === 1 ? 'track' : 'line')
    const effective = this.effective(row, project, scope)
    return { source: source?.id ?? null, modelId: effective.modelId, referenceId: effective.stateReferenceId }
  }

  /** 选一版作为这一句现在用的。这一版的音频文件不在了返回 false。 */
  selectVersion(row: LineRow, version: VersionRow): boolean {
    if (!existsSync(this.abs(row.dubbing_id, version.audio))) return false
    this.options.lines.update(row.id, {
      audio: version.audio,
      audio_duration: version.audio_duration,
      synth_source: version.source,
      synth_text: version.text,
      synth_model_id: version.model_id,
      synth_reference_id: version.reference_id,
      synth_track: version.track,
      version_id: version.id,
      updated_at: now(),
    })
    this.relayout(row.dubbing_id)
    this.touchProject(row.dubbing_id)
    return true
  }

  async readVersionAudio(version: VersionRow): Promise<Buffer | null> {
    try {
      return await readFile(this.abs(version.dubbing_id, version.audio))
    } catch {
      return null
    }
  }

  /** 导出要用的音频：只要可以导出的句子，按开始时间排好；每句用选中的那一版。 */
  exportLines(project: DubbingRow): Array<{ id: number; start: number; duration: number; file: string }> {
    const rows = new Map(this.options.lines.find({ dubbing_id: project.id }).map((row) => [row.id, row]))
    return this.allLines(project)
      .filter((line) => line.state === 'ready' && line.audioDuration !== null)
      .map((line) => ({
        id: line.id,
        start: line.start,
        duration: line.audioDuration!,
        file: this.abs(project.id, rows.get(line.id)!.audio!),
      }))
  }

  private timeline(project: DubbingRow): DubbingTimelineEntry[] {
    return this.allLines(project).map((line) => ({
      id: line.id,
      index: line.index,
      start: line.start,
      end: line.end,
      state: line.state,
      overlap: line.overlap,
    }))
  }

  /** 工程统计：句数、总时长、字数、各状态、各出声方式。 */
  private statsOf(row: DubbingRow, lines: DubbingLine[]): DubbingStats {
    const states = Object.fromEntries(dubbingLineStates.map((state) => [state, 0])) as Record<DubbingLineState, number>
    const voices: Record<VoiceCategory, number> = { convert: 0, tts: 0, silent: 0 }
    let charCount = 0
    for (const line of lines) {
      states[line.state] += 1
      if (line.category) voices[line.category] += 1
      charCount += [...line.text.replace(/\s+/gu, '')].length
    }
    return { lineCount: lines.length, duration: row.duration, charCount, states, voices }
  }

  private projectView(row: DubbingRow): DubbingProject {
    const lines = this.allLines(row)
    const material = row.material as DubbingMaterial
    const facts = dubbingMaterialFacts[material]
    const defaultVoice = this.defaultVoiceOf(row)
    const hasConvert = facts.kind === 'voice' && this.options.defaultVoiceSource('convert') !== null
    const hasTts = this.options.defaultVoiceSource('tts') !== null
    const categories: VoiceCategory[] = [...(hasConvert ? (['convert'] as const) : []), ...(hasTts ? (['tts'] as const) : []), 'silent']
    return {
      id: row.id,
      title: row.title,
      kind: row.kind as DubbingKind,
      material,
      hasVideo: facts.hasVideo,
      language: row.language as Language,
      defaultVoice: categories.includes(defaultVoice) ? defaultVoice : null,
      defaultVoiceLabel: categories.includes(defaultVoice) ? voiceCategoryLabels[defaultVoice] : null,
      voiceCategories: categories.map((category) => ({ category, label: voiceCategoryLabels[category] })),
      exportKinds: [...facts.exportKinds] as DubbingExportKind[],
      stats: this.statsOf(row, lines),
      regenerateCount: lines.filter((line) => line.needsRegenerate).length,
      activeTaskId: this.options.activeTaskId(row.id),
      characterId: row.character_id,
      modelId: row.model_id,
      referenceId: row.reference_id,
      conversionModelId: row.conversion_model_id,
      pitchShift: row.pitch_shift,
      speed: row.speed,
      conversion:
        row.converted_path !== null && row.conv_pitch_shift !== null
          ? {
              pitchShift: row.conv_pitch_shift,
              suggestedPitchShift: row.conv_suggested,
              inputPitchMedian: row.conv_input_median,
              modelPitchMedian: row.conv_model_median,
              current: row.converted_rev === row.conversion_rev,
            }
          : null,
      videoName: row.video_name,
      duration: row.duration,
      lineCount: lines.length,
      readyLineCount: lines.filter((line) => line.state === 'ready').length,
      incompleteLineCount: lines.filter((line) => ['pending', 'stale', 'missing'].includes(line.state)).length,
      overlapCount: lines.filter((line) => line.overlap).length,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  // ---- 导出 ----

  createExport(input: { dubbingId: number; originalVolume: number; allowIncomplete: boolean }): DubbingExport {
    const row = this.options.exports.insert({
      dubbing_id: input.dubbingId,
      task_id: 0,
      original_volume: input.originalVolume,
      allow_incomplete: input.allowIncomplete ? 1 : 0,
      video_path: null,
      audio_path: null,
      subtitle_path: null,
      video_size: 0,
      audio_size: 0,
      subtitle_size: 0,
      created_at: now(),
    })
    return this.exportView(row)
  }

  setExportTask(id: number, taskId: number): void {
    this.options.exports.update(id, { task_id: taskId })
  }

  listExports(dubbingId: number): DubbingExport[] {
    return this.options.exports
      .find({ dubbing_id: dubbingId }, { orderBy: 'id', direction: 'desc' })
      .map((row) => this.exportView(row))
  }

  findExport(id: number): ExportRow | undefined {
    return this.options.exports.get(id)
  }

  getExport(id: number): DubbingExport | undefined {
    const row = this.options.exports.get(id)
    return row ? this.exportView(row) : undefined
  }

  /** 一次导出的工作目录，三个文件直接写在这里；失败重试和重启后还能接着用。 */
  exportWorkDir(id: number): string {
    const row = this.options.exports.get(id)
    if (!row) throw new Error(`导出 ${id} 不存在`)
    return this.abs(row.dubbing_id, join('exports', String(id)))
  }

  /** 要产出的文件都生成好了：记下位置和大小。没有画面的工程没有成片。 */
  async finishExport(id: number): Promise<void> {
    const row = this.options.exports.get(id)
    if (!row) throw new Error(`导出 ${id} 不存在`)
    const project = this.requireProject(row.dubbing_id)
    const dir = this.exportWorkDir(id)
    const sizeOf = async (name: string) => (await stat(join(dir, name))).size
    const hasVideo = dubbingMaterialFacts[project.material as DubbingMaterial].hasVideo
    const [videoSize, audioSize, subtitleSize] = await Promise.all([
      hasVideo ? sizeOf('video.mp4') : Promise.resolve(0),
      sizeOf('audio.wav'),
      sizeOf('subtitle.srt'),
    ])
    this.options.exports.update(id, {
      video_path: hasVideo ? join('exports', String(id), 'video.mp4') : null,
      video_size: videoSize,
      audio_path: join('exports', String(id), 'audio.wav'),
      audio_size: audioSize,
      subtitle_path: join('exports', String(id), 'subtitle.srt'),
      subtitle_size: subtitleSize,
    })
  }

  exportFilePath(row: ExportRow, kind: 'video' | 'audio' | 'subtitle'): string | null {
    const relative = kind === 'video' ? row.video_path : kind === 'audio' ? row.audio_path : row.subtitle_path
    return relative ? this.abs(row.dubbing_id, relative) : null
  }

  private exportView(row: ExportRow): DubbingExport {
    const status = row.task_id ? (this.options.taskStatus(row.task_id) ?? 'failed') : 'queued'
    let files: DubbingExportFile[] | null = null
    // 音频和文稿工程没有成片，只有配音音轨和字幕两个文件。
    if (row.audio_path && row.subtitle_path) {
      const names = { video: '成片.mp4', audio: '配音音轨.wav', subtitle: '字幕.srt' }
      const sizes = { video: row.video_size, audio: row.audio_size, subtitle: row.subtitle_size }
      const kinds: DubbingExportKind[] = row.video_path ? ['video', 'audio', 'subtitle'] : ['audio', 'subtitle']
      files = kinds.map((kind) => ({
        kind,
        name: names[kind],
        size: sizes[kind],
        url: `/api/dubbings/${row.dubbing_id}/exports/${row.id}/download?kind=${kind}`,
      }))
    }
    return {
      id: row.id,
      dubbingId: row.dubbing_id,
      taskId: row.task_id,
      status,
      originalVolume: row.original_volume,
      allowIncomplete: row.allow_incomplete === 1,
      files,
      createdAt: row.created_at,
    }
  }

}
