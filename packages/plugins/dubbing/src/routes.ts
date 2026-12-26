// 配音接口，对应 docs/api.md 第 9 节。这里只管请求的解析和校验、响应的形状。
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from 'cordis'
import type { Request, Response } from '@cordisjs/plugin-server'
import {
  ErrorCodes,
  dubbingKinds,
  dubbingMaterialFacts,
  dubbingMaterials,
  rvcPitchShiftRange,
  ttsSpeedRange,
  silentVoiceSource,
  type DubbingKind,
  type DubbingLine,
  type DubbingMaterial,
  type DubbingMaterialInfo,
  type Language,
  type ParsedDubbingLine,
  type Task,
  type VoiceSourceScope,
} from '@cyrano/shared'
import { AppError, json, noContent, parsePagination, readJsonObject } from '@cyrano/server-util'
import {
  InvalidMediaError,
  probeMediaDuration,
  probeVideo,
  type MediaTools,
} from '@cyrano/server-util/media'
import { exportSteps, type ExportPayload } from './export'
import { previewArgs } from './mix'
import { recognizeSteps, type RecognizePayload } from './recognition'
import { runFfmpeg } from './media'
import type { LineSourceRegistry, VoiceSourceRegistry } from './registry'
import type { CreateProjectInput, DubbingRow, DubbingStore, UpdateLineInput, UpdateProjectInput } from './store'
import { synthesisSteps, type SynthesisPayload } from './synthesis'

type Fields = Record<string, unknown>

const notFound = () => AppError.notFound('配音工程不存在', ErrorCodes.dubbingNotFound)
const lineNotFound = () => AppError.notFound('台词不存在', ErrorCodes.dubbingLineNotFound)
const exportNotFound = () => AppError.notFound('导出记录不存在', ErrorCodes.dubbingExportNotFound)
const versionNotFound = () => AppError.notFound('这一句没有这个生成版本', ErrorCodes.dubbingLineVersionNotFound)

// 界面上四种材料的叫法和说明，新建配音时直接显示。
const materialTexts: Record<DubbingMaterial, { title: string; description: string }> = {
  'video-voice': { title: '视频，里面有我念的台词', description: '自动识别出每句台词，再把你的声音换成角色的声音。' },
  'video-subtitle': { title: '视频 + 字幕', description: '直接用字幕当台词，用角色的声音 TTS 出来。' },
  audio: { title: '一段我念的音频', description: '识别出台词，换成角色的声音；没有画面，导出音频和字幕。' },
  script: { title: '一篇文稿', description: '按句拆开，用角色的声音 TTS，一句接一句排好；导出音频和字幕。' },
}

const languages: readonly Language[] = ['zh', 'ja']

/** 文稿拆出的句子，还没有时间；时间由存储按先后依次排。 */
const timelessLines = (sentences: string[]): ParsedDubbingLine[] =>
  sentences.map((text) => ({ start: 0, end: 0.8, text }))

function idOf(req: { params: unknown }, notFoundError: () => AppError = notFound): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw notFoundError()
  return id
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw AppError.badRequest(`${field} 必须是正整数`)
  }
  return value
}

function optionalId(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  return positiveInt(value, field)
}

function optionalString(body: Fields, field: string): string | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw AppError.badRequest(`${field} 必须是字符串`)
  return value
}

function requiredText(body: Fields, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || !value.trim()) throw AppError.badRequest(`${field} 不能为空`)
  return value.trim()
}

function isFile(value: unknown): value is File {
  return typeof value === 'object' && value !== null && typeof (value as File).stream === 'function'
}

async function readForm(req: Request): Promise<FormData> {
  const type = req.headers.get('content-type') ?? ''
  if (!type.includes('multipart/form-data')) throw AppError.badRequest('请求必须是表单（multipart/form-data）')
  try {
    return await req.formData()
  } catch {
    throw AppError.badRequest('表单内容无法解析')
  }
}

/** 上传的文件先落到临时目录，返回路径；调用方用完负责删。 */
async function saveUpload(file: File, tmpDir: string): Promise<string> {
  await mkdir(tmpDir, { recursive: true })
  const ext = extname(file.name).toLowerCase().replace(/[^.a-z0-9]/g, '')
  const target = join(tmpDir, `${randomUUID()}${ext}`)
  await pipeline(Readable.fromWeb(file.stream() as never), createWriteStream(target))
  return target
}

function invalidParameter(message: string, details: Record<string, unknown> = {}): AppError {
  return new AppError(422, ErrorCodes.invalidParameter, message, details)
}

function formText(form: FormData, field: string): string | null {
  const value = form.get(field)
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function truthy(value: FormDataEntryValue | null): boolean {
  return typeof value === 'string' && (value === 'true' || value === '1')
}

/** 读一个可以为空的 JSON 对象请求体。 */
async function readOptionalObject(req: Request): Promise<Fields> {
  const text = (await req.text()).trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Fields
  } catch {
    // 落到下面统一报错
  }
  throw AppError.badRequest('请求体不是合法的 JSON')
}

/** TTS 语速：在语速范围内的数字；null 为原速。 */
function speedOf(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < ttsSpeedRange.min || value > ttsSpeedRange.max) {
    throw invalidParameter(`speed 必须是 ${ttsSpeedRange.min} 到 ${ttsSpeedRange.max} 的数字，或者 null 表示原速`, { name: 'speed', value })
  }
  return value
}

/** 变调：整数，-24 到 24 半音；null 表示自动。 */
function pitchShiftOf(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < rvcPitchShiftRange.min || value > rvcPitchShiftRange.max) {
    throw invalidParameter(`pitchShift 必须是 ${rvcPitchShiftRange.min} 到 ${rvcPitchShiftRange.max} 的整数，或者 null 表示自动`, {
      name: 'pitchShift',
      value,
    })
  }
  return value
}

export interface RouteDeps {
  store: DubbingStore
  lineSources: LineSourceRegistry
  voiceSources: VoiceSourceRegistry
  media: MediaTools
}

export function registerRoutes(ctx: Context, { store, lineSources, voiceSources, media }: RouteDeps): void {
  const server = ctx.server
  const logger = ctx.logger('dubbing')

  const unknownLineSource = (source: string | null) =>
    new AppError(422, ErrorCodes.dubbingLineSourceUnknown, '没有可用的台词来源，或者指定的来源不认识', {
      source,
      available: lineSources.list().map((item) => item.id),
    })

  /** 用台词来源解析一份字幕；解析失败统一成 srt_parse_failed，没有句子也算失败。 */
  const parseLines = (
    parse: (content: Buffer, fileName: string) => { lines: ParsedDubbingLine[]; skipped: number },
    content: Buffer,
    fileName: string,
  ): { lines: ParsedDubbingLine[]; skipped: number } => {
    let parsed
    try {
      parsed = parse(content, fileName)
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError(422, ErrorCodes.srtParseFailed, `字幕解析失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!parsed.lines.length) throw new AppError(422, ErrorCodes.srtParseFailed, '字幕里没有可用的句子', { line: null })
    return parsed
  }

  /** 这个工程正被哪些排队或运行中的任务使用。合成和导出都算。 */
  const activeTasks = (id: number): Task[] => {
    const tasks = [...ctx.task.usersOf({ type: 'dubbing', id }), ...ctx.task.usersOf({ type: 'dubbing-export', id })]
    return [...new Map(tasks.map((task) => [task.id, task])).values()].sort((a, b) => a.id - b.id)
  }
  const ensureIdle = (id: number, what: string) => {
    const tasks = activeTasks(id)
    if (!tasks.length) return
    throw AppError.conflict(`${what}：配音工程正被任务使用，等任务结束或取消后再试`, ErrorCodes.resourceInUse, {
      resource: { type: 'dubbing', id },
      tasks: tasks.map((task) => task.id),
    })
  }

  /**
   * 角色现有的默认选择：逐句合成的来源给默认模型和参考音频，整条音轨变声的来源给变声模型。
   * 变声模型只有变声配音（自己有录音）的工程用。
   */
  const defaultsFor = (characterId: number, kind: DubbingKind) => {
    const picked = { modelId: null as number | null, referenceId: null as number | null, conversionModelId: null as number | null }
    for (const provider of voiceSources.all()) {
      const defaults = provider.defaults?.(characterId)
      if (!defaults) continue
      if ((provider.scope ?? 'line') === 'track') {
        if (kind === 'voice') picked.conversionModelId ??= defaults.modelId
      } else {
        picked.modelId ??= defaults.modelId
        picked.referenceId ??= defaults.referenceId
      }
    }
    return picked
  }

  /** 一次合成要用的句子：静音的不要，已经可以导出的也不要。 */
  const needingSynthesis = (lines: DubbingLine[]): DubbingLine[] =>
    lines.filter((line) => line.voice !== silentVoiceSource && line.state !== 'ready' && line.state !== 'synthesizing')

  /** 这一类工程里某个声音选择实际落到哪一类来源；静音和没有来源为 null。 */
  const scopeOf = (project: DubbingRow, voice: string | null): VoiceSourceScope | null => {
    if (voice === silentVoiceSource) return null
    const provider = voice ? voiceSources.get(voice) : voiceSources.firstOf(store.defaultVoiceOf(project))
    return provider ? (provider.scope ?? 'line') : null
  }

  /** 整条音轨变声的来源看工程的变声设置：模型是变声模型，参考音频一栏放设置的修订号。 */
  const checkLine = (line: DubbingLine, project: DubbingRow, scope: VoiceSourceScope) => ({
    id: line.id,
    characterId: project.character_id,
    text: line.text,
    modelId: scope === 'track' ? project.conversion_model_id : line.effectiveModelId,
    referenceId: scope === 'track' ? project.conversion_rev : line.effectiveReferenceId,
  })

  /**
   * 发起合成。一批只登记一个任务，所有句子都放进这个任务；
   * 先检查来源和每句的模型、参考音频，有问题就不发起。
   */
  const enqueueSynthesis = (
    project: DubbingRow,
    lines: DubbingLine[],
    options: { force?: boolean; source?: string } = {},
  ): { taskId: number; lineIds: number[]; count: number } => {
    const tasks = activeTasks(project.id)
    if (tasks.length) {
      throw AppError.conflict('这个工程已经有合成或导出任务在跑，等它结束再发起', ErrorCodes.dubbingBusy, {
        taskId: tasks[0]!.id,
        tasks: tasks.map((task) => task.id),
      })
    }
    // 明确点名要合成哪几句时，即使已经可以导出也重新合成；不点名就只补没合成的。
    // 变声配音里两类来源可以同时存在：只发起点名的那一种。
    const ofSource = options.source ? lines.filter((line) => line.voiceSource === options.source) : lines
    const selected = options.force ? ofSource.filter((line) => line.voice !== silentVoiceSource) : needingSynthesis(ofSource)
    if (!selected.length) {
      throw AppError.conflict('没有需要合成的句子', ErrorCodes.dubbingNothingToSynthesize)
    }
    const sourceIds = new Set(selected.map((line) => line.voiceSource).filter((id): id is string => id !== null))
    if (!sourceIds.size) {
      throw AppError.conflict('没有可用的声音来源插件', ErrorCodes.dubbingVoiceSourceUnavailable, { source: null })
    }
    if (sourceIds.size > 1) {
      throw AppError.conflict('一批里只能合成同一种声音来源', ErrorCodes.dubbingLineUnavailable, {
        sources: [...sourceIds],
      })
    }
    const sourceId = [...sourceIds][0]!
    const provider = voiceSources.get(sourceId)
    if (!provider) {
      throw AppError.conflict(`声音来源 ${sourceId} 没有启用`, ErrorCodes.dubbingVoiceSourceUnavailable, { source: sourceId })
    }
    const unavailable = selected
      .map((line) => ({ line, reason: provider.check(checkLine(line, project, provider.scope ?? 'line')) }))
      .filter((item): item is { line: DubbingLine; reason: string } => item.reason !== null)
    if (unavailable.length) {
      throw AppError.conflict('有句子现在不能合成', ErrorCodes.dubbingLineUnavailable, {
        count: unavailable.length,
        lines: unavailable.map((item) => ({ id: item.line.id, index: item.line.index, reason: item.reason })),
      })
    }

    return launchSynthesis(project, selected, options.force === true)
  }

  /**
   * 把这些句子放进一个合成任务。用到的角色、模型、参考音频在任务结束前不能删。
   * force 写进任务参数：重试时照样知道这些句子要重做，不会因为“已就绪”被跳过。
   */
  const launchSynthesis = (
    project: DubbingRow,
    selected: DubbingLine[],
    force: boolean,
  ): { taskId: number; lineIds: number[]; count: number } => {
    const uses = [{ type: 'character', id: project.character_id }]
    for (const line of selected) {
      const scope = line.voiceSource ? (voiceSources.get(line.voiceSource)?.scope ?? 'line') : 'line'
      if (scope === 'track') {
        if (project.conversion_model_id !== null) uses.push({ type: 'rvc-model', id: project.conversion_model_id })
      } else {
        if (line.effectiveModelId !== null) uses.push({ type: 'model', id: line.effectiveModelId })
        if (line.effectiveReferenceId !== null) uses.push({ type: 'reference', id: line.effectiveReferenceId })
      }
    }
    const unique = [...new Map(uses.map((item) => [`${item.type}:${item.id}`, item])).values()]
    const task = ctx.task.enqueue<SynthesisPayload>({
      type: 'dubbing',
      target: { type: 'dubbing', id: project.id },
      belongsTo: { type: 'dubbing', id: project.id },
      uses: unique,
      steps: synthesisSteps,
      payload: { dubbingId: project.id, lineIds: selected.map((line) => line.id), force },
    })
    const lineIds = selected.map((line) => line.id)
    store.setLineTask(lineIds, task.id)
    return { taskId: task.id, lineIds, count: lineIds.length }
  }

  /** 改一句之后自动补合成这一句。工程忙或这句现在合成不了就放过，界面自己会标出过期。 */
  const autoSynthesize = (project: DubbingRow, line: DubbingLine): number | null => {
    if (line.voice === silentVoiceSource || line.audioDuration === null) return null
    if (line.state === 'missing' || line.state === 'synthesizing') return null
    try {
      return enqueueSynthesis(project, [line]).taskId
    } catch (error) {
      if (error instanceof AppError) {
        logger.warn(`自动重新合成第 ${line.index + 1} 句没有发起：${error.message}`)
        return null
      }
      throw error
    }
  }

  // ---- 扩展点：有哪些台词来源和声音来源 ----

  server.get('/api/dubbings/line-sources', async (_req, res) => {
    json(res, 200, lineSources.list())
  })

  server.get('/api/dubbings/voice-sources', async (_req, res) => {
    json(res, 200, voiceSources.list())
  })

  // ---- 工程 ----

  server.get('/api/dubbings', async (_req, res) => {
    json(res, 200, store.listProjects())
  })

  // 带 characterId 时按这个角色能不能出声来算：没有变声模型，变声的材料就用不了；没有 TTS 模型和参考音频，TTS 的材料就用不了。
  server.get('/api/dubbings/materials', async (req, res) => {
    const rawCharacter = req.query.get('characterId')
    const characterId = rawCharacter && /^\d+$/.test(rawCharacter) && Number(rawCharacter) > 0 ? Number(rawCharacter) : null
    if (rawCharacter && characterId === null) throw AppError.badRequest('characterId 必须是正整数')
    const items: DubbingMaterialInfo[] = dubbingMaterials.map((material) => {
      const facts = dubbingMaterialFacts[material]
      const lineSource = facts.lineSourceInput === 'audio' ? lineSources.firstAudio() : facts.lineSourceInput === 'text' ? lineSources.firstText() : lineSources.first()
      const voiceSource = voiceSources.firstOf(facts.defaultVoice)
      const missing = [
        lineSource ? null : facts.lineSourceInput === 'audio' ? '没有识别台词的插件' : facts.lineSourceInput === 'text' ? '没有拆文稿的插件' : '没有导入字幕的插件',
        voiceSource ? null : facts.defaultVoice === 'convert' ? '没有变声的插件' : '没有 TTS 的插件',
        voiceSource && characterId !== null && voiceSource.ready && !voiceSource.ready(characterId)
          ? facts.defaultVoice === 'convert'
            ? '这个角色还没有变声模型'
            : '这个角色还没有 TTS 模型或参考音频'
          : null,
      ].filter((reason): reason is string => reason !== null)
      return {
        material,
        ...materialTexts[material],
        hasVideo: facts.hasVideo,
        defaultVoice: facts.defaultVoice,
        exportKinds: [...facts.exportKinds],
        available: missing.length === 0,
        unavailableReason: missing.length ? missing.join('；') : null,
      }
    })
    json(res, 200, items)
  })

  server.post('/api/dubbings', async (req, res) => {
    const form = await readForm(req)
    const title = formText(form, 'title')
    if (!title) throw AppError.badRequest('title 不能为空')
    const kindText = formText(form, 'kind')
    if (kindText && !(dubbingKinds as readonly string[]).includes(kindText)) {
      throw new AppError(422, ErrorCodes.dubbingKindUnsupported, '工程类型只能是 subtitle（字幕配音）或 voice（变声配音）', {
        kind: kindText,
        allowed: [...dubbingKinds],
      })
    }
    // 材料决定工程类型；不给材料就按旧的 kind（默认字幕配音）当作视频。
    const materialText = formText(form, 'material')
    let material: DubbingMaterial
    if (materialText) {
      if (!(dubbingMaterials as readonly string[]).includes(materialText)) {
        throw new AppError(422, ErrorCodes.dubbingMaterialUnsupported, '材料只能是 video-voice、video-subtitle、audio 或 script', {
          material: materialText,
          allowed: [...dubbingMaterials],
        })
      }
      material = materialText as DubbingMaterial
      if (kindText && dubbingMaterialFacts[material].kind !== kindText) {
        throw invalidParameter('kind 和 material 对不上：材料决定工程类型，不用再给 kind', { kind: kindText, material })
      }
    } else {
      material = kindText === 'voice' ? 'video-voice' : 'video-subtitle'
    }
    const facts = dubbingMaterialFacts[material]
    const characterRaw = form.get('characterId')
    if (typeof characterRaw !== 'string' || !/^\d+$/.test(characterRaw) || Number(characterRaw) < 1) {
      throw AppError.badRequest('characterId 必须是正整数')
    }
    const characterId = Number(characterRaw)
    const character = ctx.character.getCharacter(characterId)
    if (!character) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    const languageText = formText(form, 'language')
    if (languageText && !(languages as readonly string[]).includes(languageText)) {
      throw invalidParameter('language 只能是 zh 或 ja', { language: languageText })
    }
    const language = (languageText ?? character.language) as Language
    const file = form.get('file')

    // 台词先解析好再建工程：解析不了就什么都不留。
    let initial: { lines: ParsedDubbingLine[]; skipped: number } | null = null
    if (material === 'script') {
      const textField = form.get('text')
      let content: string
      if (typeof textField === 'string' && textField.trim()) content = textField
      else if (isFile(file)) content = Buffer.from(await file.arrayBuffer()).toString('utf8').replace(/^\uFEFF/, '')
      else throw AppError.badRequest('文稿材料要给 text（正文）或 file（.txt 文件）')
      const provider = lineSources.firstText()
      if (!provider?.split) throw unknownLineSource(null)
      const sentences = provider.split(content)
      if (!sentences.length) throw new AppError(422, ErrorCodes.dubbingScriptEmpty, '文稿里没有可以念的句子')
      initial = { lines: timelessLines(sentences), skipped: 0 }
    } else if (!isFile(file)) {
      throw AppError.badRequest(`file 必须是${facts.hasVideo ? '视频' : '音频'}文件`)
    }
    const subtitle = form.get('subtitle')
    if (material === 'video-subtitle' && isFile(subtitle)) {
      const provider = lineSources.first()
      if (!provider?.parse) throw unknownLineSource(null)
      initial = parseLines(provider.parse, Buffer.from(await subtitle.arrayBuffer()), subtitle.name)
    }

    let tmp: string | null = null
    try {
      let input: CreateProjectInput
      if (material === 'script') {
        const defaults = defaultsFor(characterId, facts.kind)
        input = { title, material, characterId, language, videoFile: null, videoName: title, duration: 0, hasAudio: false, ...defaults }
      } else {
        const upload = file as File
        await mkdir(store.tmp, { recursive: true })
        tmp = await saveUpload(upload, store.tmp)
        let info: { duration: number; hasAudio: boolean }
        try {
          info = facts.hasVideo ? await probeVideo(tmp, media) : { duration: await probeMediaDuration(tmp, media), hasAudio: true }
        } catch (error) {
          if (error instanceof InvalidMediaError) {
            throw new AppError(422, ErrorCodes.dubbingVideoInvalid, `读不出这个${facts.hasVideo ? '视频' : '音频'}：${error.message}`, {
              name: upload.name,
            })
          }
          throw error
        }
        if (facts.kind === 'voice' && !info.hasAudio) {
          throw new AppError(422, ErrorCodes.dubbingVideoInvalid, '要配的是你自己的声音，这个视频没有音轨', { name: upload.name })
        }
        const defaults = defaultsFor(characterId, facts.kind)
        input = {
          title,
          material,
          characterId,
          language,
          videoFile: tmp,
          videoName: upload.name || (facts.hasVideo ? '视频' : '音频'),
          duration: info.duration,
          hasAudio: info.hasAudio,
          ...defaults,
        }
      }
      const project = await store.createProject(input)
      if (initial) {
        try {
          await store.replaceLines(store.requireProject(project.id), initial.lines, initial.skipped)
        } catch (error) {
          await store.removeProject(project.id)
          throw error
        }
      }
      json(res, 201, store.getDetail(project.id))
    } finally {
      if (tmp) await rm(tmp, { force: true })
    }
  })

  server.get('/api/dubbings/:id', async (req, res) => {
    const detail = store.getDetail(idOf(req))
    if (!detail) throw notFound()
    json(res, 200, detail)
  })

  server.patch('/api/dubbings/:id', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    ensureIdle(id, '不能修改')
    const body = await readJsonObject(req)
    const patch: UpdateProjectInput = {}
    if (body.title !== undefined) patch.title = requiredText(body, 'title')
    // 换角色：默认模型、参考音频、变声模型随之换成新角色的；这一段放在前面，同一个请求里明确给的值再覆盖它。
    if (body.characterId !== undefined) {
      const characterId = positiveInt(body.characterId, 'characterId')
      if (!ctx.character.getCharacter(characterId)) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
      patch.characterId = characterId
      const defaults = defaultsFor(characterId, project.kind as DubbingKind)
      patch.modelId = defaults.modelId
      patch.referenceId = defaults.referenceId
      if (project.kind === 'voice') patch.conversionModelId = defaults.conversionModelId
    }
    if (body.defaultVoice !== undefined) {
      const choice = body.defaultVoice
      if (choice !== null && choice !== 'convert' && choice !== 'tts') {
        throw new AppError(422, ErrorCodes.dubbingVoiceSourceUnknown, '默认出声方式只能是 convert（变声）、tts 或 null（按材料）', {
          category: choice,
          allowed: ['convert', 'tts'],
        })
      }
      if (choice !== null && !voiceSources.firstOf(choice) || choice === 'convert' && project.kind !== 'voice') {
        throw new AppError(
          422,
          ErrorCodes.dubbingVoiceSourceUnknown,
          choice === 'convert' && project.kind !== 'voice' ? '这个工程没有你自己的录音，不能选变声' : '这一类出声方式现在没有可用的声音来源',
          { category: choice },
        )
      }
      patch.defaultVoice = choice
    }
    const modelId = optionalId(body.modelId, 'modelId')
    if (modelId !== undefined) patch.modelId = modelId
    const referenceId = optionalId(body.referenceId, 'referenceId')
    if (referenceId !== undefined) patch.referenceId = referenceId
    const conversionModelId = optionalId(body.conversionModelId, 'conversionModelId')
    if (conversionModelId !== undefined) patch.conversionModelId = conversionModelId
    if (body.pitchShift !== undefined) patch.pitchShift = pitchShiftOf(body.pitchShift)
    if (body.speed !== undefined) patch.speed = speedOf(body.speed)
    if ((patch.conversionModelId !== undefined || patch.pitchShift !== undefined) && project.kind !== 'voice') {
      throw invalidParameter('变声的模型和变调只有变声配音工程能设', { kind: project.kind })
    }
    store.updateProject(id, patch)
    json(res, 200, store.getDetail(id))
  })

  server.delete('/api/dubbings/:id', async (req, res) => {
    const id = idOf(req)
    if (!store.findProject(id)) throw notFound()
    ensureIdle(id, '不能删除')
    await store.removeProject(id)
    noContent(res)
  })

  // 原材料（视频或音频）。/video 是旧名，行为相同。
  const serveMaterial = async (req: Request & { params: unknown }, res: Response): Promise<void> => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    if (!project.video_path) throw AppError.notFound('文稿工程没有原材料文件', ErrorCodes.dubbingFileMissing)
    const file = store.videoPath(id)
    let size: number
    try {
      size = (await stat(file)).size
    } catch {
      throw AppError.notFound('原材料文件不在了', ErrorCodes.dubbingFileMissing)
    }
    const ext = extname(file).toLowerCase()
    const types: Record<string, string> = {
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.mov': 'video/quicktime',
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.flac': 'audio/flac',
      '.ogg': 'audio/ogg',
      '.opus': 'audio/ogg',
    }
    const type = types[ext] ?? (dubbingMaterialFacts[project.material as DubbingMaterial].hasVideo ? 'video/mp4' : 'audio/mpeg')
    res.headers.set('content-type', type)
    res.headers.set('accept-ranges', 'bytes')
    res.headers.set('cache-control', 'no-cache')
    const range = req.headers.get('range')
    if (!range) {
      res.status = 200
      res.bytes(await readFile(file))
      return
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    const start = match && match[1] ? Number(match[1]) : 0
    const end = match && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
    if (!match || start > end || start >= size) {
      res.status = 416
      res.headers.set('content-range', `bytes */${size}`)
      return
    }
    const data = await readFile(file)
    res.status = 206
    res.headers.set('content-range', `bytes ${start}-${end}/${size}`)
    res.headers.set('content-length', String(end - start + 1))
    res.bytes(data.subarray(start, end + 1))
  }
  server.get('/api/dubbings/:id/material', serveMaterial)
  server.get('/api/dubbings/:id/video', serveMaterial)

  // ---- 导入台词 ----

  server.post('/api/dubbings/:id/import', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    ensureIdle(id, '不能导入台词')
    const form = await readForm(req)
    const file = form.get('file')
    if (!isFile(file)) throw AppError.badRequest('file 必须是字幕文件')
    const sourceId = formText(form, 'source')
    // 文稿工程只能换文稿（按句拆开的来源），别的工程只能导入带时间的文件。
    const wantsText = project.material === 'script'
    const provider = sourceId ? lineSources.get(sourceId) : wantsText ? lineSources.firstText() : lineSources.first()
    if (!provider || (wantsText ? !provider.split : !provider.parse)) throw unknownLineSource(sourceId)
    const existing = store.getProject(id)!
    if (existing.lineCount > 0 && !truthy(form.get('replace'))) {
      throw AppError.conflict('已经有台词表，替换要先确认', ErrorCodes.dubbingLinesExist, {
        count: existing.lineCount,
      })
    }

    const content = Buffer.from(await file.arrayBuffer())
    let parsed: { lines: ParsedDubbingLine[]; skipped: number }
    if (wantsText) {
      const sentences = provider.split!(content.toString('utf8').replace(/^\uFEFF/, ''))
      if (!sentences.length) throw new AppError(422, ErrorCodes.dubbingScriptEmpty, '文稿里没有可以念的句子')
      parsed = { lines: timelessLines(sentences), skipped: 0 }
    } else {
      parsed = parseLines(provider.parse!, content, file.name)
    }
    const result = await store.replaceLines(project, parsed.lines, parsed.skipped)
    json(res, 200, { ...result, dubbing: store.getDetail(id) })
  })

  // ---- 台词表 ----

  server.get('/api/dubbings/:id/lines', async (req, res) => {
    const id = idOf(req)
    if (!store.findProject(id)) throw notFound()
    const { page, size } = parsePagination(req.query)
    json(res, 200, store.listLines(id, page, size))
  })

  server.patch('/api/dubbings/:id/lines/:lineId', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    const lineId = idOf({ params: { id: (req.params as { lineId: string }).lineId } }, lineNotFound)
    const found = store.findLine(lineId)
    if (!found || found.row.dubbing_id !== id) throw lineNotFound()
    ensureIdle(id, '不能改台词')
    const body = await readJsonObject(req)

    const patch: UpdateLineInput = {}
    let textChanged = false
    let selectionChanged = false
    // 界面把重新生成留给用户一次批量做时，带 regenerate: false，句子停在“需要重新生成”。
    if (body.regenerate !== undefined && typeof body.regenerate !== 'boolean') {
      throw AppError.badRequest('regenerate 必须是 true 或 false')
    }
    if (project.material === 'script' && (body.start !== undefined || body.end !== undefined)) {
      throw invalidParameter('文稿里每句的时间由后端按合成出来的长短依次排，不能手动改', { lineId: found.row.id })
    }
    if (body.text !== undefined) {
      if (typeof body.text !== 'string') throw AppError.badRequest('text 必须是字符串')
      patch.text = body.text
      textChanged = body.text !== found.row.text
    }
    if (body.start !== undefined) {
      if (typeof body.start !== 'number' || !Number.isFinite(body.start) || body.start < 0) {
        throw invalidParameter('start 必须是不小于 0 的数字')
      }
      patch.start = body.start
    }
    if (body.end !== undefined) {
      if (typeof body.end !== 'number' || !Number.isFinite(body.end)) {
        throw invalidParameter('end 必须是数字')
      }
      patch.end = body.end
    }
    const start = patch.start ?? found.row.start_time
    const end = patch.end ?? (patch.start !== undefined ? start + (found.row.end_time - found.row.start_time) : found.row.end_time)
    if (end <= start + 0.0005) throw invalidParameter('结束时间必须大于开始时间', { start, end })

    if (body.voice !== undefined) {
      let voice = body.voice
      // 出声方式（tts、convert）换成这一类里第一个登记的声音来源存下。
      if (voice === 'tts' || voice === 'convert') {
        const picked = voiceSources.firstOf(voice)
        if (!picked) {
          throw new AppError(422, ErrorCodes.dubbingVoiceSourceUnknown, '这一类出声方式现在没有可用的声音来源', {
            category: voice,
            available: voiceSources.list().map((item) => item.id),
          })
        }
        voice = picked.id
      }
      if (voice === null) {
        patch.voice = null
      } else if (typeof voice !== 'string') {
        throw AppError.badRequest('voice 必须是字符串或 null')
      } else if (voice !== silentVoiceSource && !voiceSources.get(voice)) {
        throw new AppError(422, ErrorCodes.dubbingVoiceSourceUnknown, `没有这个声音来源：${voice}`, {
          source: voice,
          available: voiceSources.list().map((item) => item.id),
        })
      } else if (project.kind !== 'voice' && voice !== silentVoiceSource && scopeOf(project, voice) === 'track') {
        throw new AppError(422, ErrorCodes.dubbingVoiceSourceUnknown, `没有自己录音的工程不能用变声：${voice}`, {
          source: voice,
          available: voiceSources.list().filter((item) => item.scope === 'line').map((item) => item.id),
        })
      } else {
        patch.voice = voice
      }
      selectionChanged = patch.voice !== found.row.voice
    }
    // 这一句改完之后实际用哪一类来源：整条音轨变声的句子不看文字、模型和参考音频，位置也跟着原声。
    const scope = scopeOf(project, patch.voice !== undefined ? patch.voice : found.row.voice)
    const modelId = optionalId(body.modelId, 'modelId')
    if (modelId !== undefined) {
      patch.modelId = modelId
      selectionChanged ||= scope !== 'track' && modelId !== found.row.model_id
    }
    const referenceId = optionalId(body.referenceId, 'referenceId')
    if (referenceId !== undefined) {
      patch.referenceId = referenceId
      selectionChanged ||= scope !== 'track' && referenceId !== found.row.reference_id
    }
    if (!Object.keys(patch).length) throw AppError.badRequest('要改 text、start、end、voice、modelId 或 referenceId')
    if (project.kind === 'voice' && scope === 'track' && (patch.start !== undefined || patch.end !== undefined)) {
      throw invalidParameter('变声的句子位置跟着原声，不能挪动；要调位置，先把这一句换成别的声音来源', {
        lineId: found.row.id,
      })
    }

    const updated = store.updateLine(found.row, patch)
    const line = store.lineView(updated)
    // 只有已经合成过的句子才自动重合成；新句子等用户发起整批合成。
    const retrigger = selectionChanged || (textChanged && scope !== 'track')
    const taskId = retrigger && body.regenerate !== false ? autoSynthesize(project, line) : null
    json(res, 200, { line: store.lineView(updated), taskId })
  })

  server.get('/api/dubbings/:id/lines/:lineId/audio', async (req, res) => {
    const id = idOf(req)
    if (!store.findProject(id)) throw notFound()
    const lineId = idOf({ params: { id: (req.params as { lineId: string }).lineId } }, lineNotFound)
    const found = store.findLine(lineId)
    if (!found || found.row.dubbing_id !== id) throw lineNotFound()
    const data = await store.readLineAudio(found.row)
    if (!data) throw AppError.notFound('这一句还没有合成出的音频', ErrorCodes.dubbingLineAudioMissing)
    res.status = 200
    res.headers.set('content-type', 'audio/wav')
    res.headers.set('cache-control', 'no-cache')
    res.bytes(data)
  })

  // ---- 生成历史 ----

  /** 取工程、台词和（可选的）版本；对不上的按各自的错误码返回 404。 */
  const versionContext = (req: Request & { params: unknown }) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    const lineId = idOf({ params: { id: (req.params as { lineId: string }).lineId } }, lineNotFound)
    const found = store.findLine(lineId)
    if (!found || found.row.dubbing_id !== id) throw lineNotFound()
    const rawVersion = (req.params as { versionId?: string }).versionId
    if (rawVersion === undefined) return { id, found, version: undefined }
    const version = store.findVersion(/^\d+$/.test(rawVersion) ? Number(rawVersion) : 0)
    if (!version || version.line_id !== found.row.id) throw versionNotFound()
    return { id, found, version }
  }

  server.get('/api/dubbings/:id/lines/:lineId/versions', async (req, res) => {
    const { found } = versionContext(req)
    json(res, 200, store.listVersions(found.row))
  })

  server.get('/api/dubbings/:id/lines/:lineId/versions/:versionId/audio', async (req, res) => {
    const { version } = versionContext(req)
    const data = await store.readVersionAudio(version!)
    if (!data) throw AppError.notFound('这一版的音频文件不在了', ErrorCodes.dubbingLineAudioMissing)
    res.status = 200
    res.headers.set('content-type', 'audio/wav')
    res.headers.set('cache-control', 'no-cache')
    res.bytes(data)
  })

  server.post('/api/dubbings/:id/lines/:lineId/versions/:versionId/select', async (req, res) => {
    const { id, found, version } = versionContext(req)
    ensureIdle(id, '不能选生成版本')
    if (!store.selectVersion(found.row, version!)) {
      throw AppError.notFound('这一版的音频文件不在了', ErrorCodes.dubbingLineAudioMissing)
    }
    json(res, 200, { line: store.lineView(store.findLine(found.row.id)!.row) })
  })

  // ---- 识别生成台词 ----

  server.post('/api/dubbings/:id/recognize', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    ensureIdle(id, '不能识别台词')
    const body = await readOptionalObject(req)
    if (body.source !== undefined && typeof body.source !== 'string') throw AppError.badRequest('source 必须是字符串')
    if (body.replace !== undefined && typeof body.replace !== 'boolean') throw AppError.badRequest('replace 必须是 true 或 false')
    const provider = body.source ? lineSources.get(body.source) : lineSources.firstAudio()
    if (!provider || provider.input !== 'audio' || !provider.recognize) {
      throw new AppError(422, ErrorCodes.dubbingLineSourceUnknown, '没有可用的识别来源，或者指定的来源不是从音轨识别的', {
        source: body.source ?? null,
        available: lineSources.list().filter((item) => item.input === 'audio').map((item) => item.id),
      })
    }
    if (project.has_audio !== 1) {
      throw new AppError(422, ErrorCodes.dubbingVideoInvalid, '这个视频没有音轨，识别不出台词', { name: project.video_name })
    }
    const existing = store.getProject(id)!
    if (existing.lineCount > 0 && body.replace !== true) {
      throw AppError.conflict('已经有台词表，替换要先确认', ErrorCodes.dubbingLinesExist, { count: existing.lineCount })
    }
    const task = ctx.task.enqueue<RecognizePayload>({
      type: 'dubbing-recognize',
      target: { type: 'dubbing-recognize', id },
      belongsTo: { type: 'dubbing', id },
      uses: [
        { type: 'dubbing', id },
        { type: 'character', id: project.character_id },
      ],
      steps: recognizeSteps,
      payload: { dubbingId: id, source: provider.id },
    })
    json(res, 202, { taskId: task.id })
  })

  // ---- 合成 ----

  server.post('/api/dubbings/:id/synthesize', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    const body = await readOptionalObject(req)
    if (body.source !== undefined && typeof body.source !== 'string') throw AppError.badRequest('source 必须是字符串')
    const projectLines = store.allLines(project)
    let candidates: DubbingLine[]
    if (body.lineIds !== undefined) {
      if (!Array.isArray(body.lineIds) || !body.lineIds.length) throw AppError.badRequest('lineIds 必须是非空数组')
      const ids = new Set(body.lineIds.map((item) => positiveInt(item, 'lineIds')))
      const missing = [...ids].filter((lineId) => !projectLines.some((line) => line.id === lineId))
      if (missing.length) throw new AppError(404, ErrorCodes.dubbingLineNotFound, '有台词不在这个工程里', { lineIds: missing })
      candidates = projectLines.filter((line) => ids.has(line.id))
    } else {
      candidates = projectLines
    }
    const result = enqueueSynthesis(project, candidates, { force: body.lineIds !== undefined, source: body.source })
    json(res, 202, result)
  })

  // 生成所有需要重新生成的：没生成过的、已过期的、上次出错的；变声和 TTS 的句子可以混在一个任务里。
  server.post('/api/dubbings/:id/regenerate', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    const tasks = activeTasks(id)
    if (tasks.length) {
      throw AppError.conflict('这个工程已经有合成或导出任务在跑，等它结束再发起', ErrorCodes.dubbingBusy, {
        taskId: tasks[0]!.id,
        tasks: tasks.map((task) => task.id),
      })
    }
    const selected = store.allLines(project).filter((line) => line.needsRegenerate)
    if (!selected.length) throw AppError.conflict('没有需要重新生成的句子', ErrorCodes.dubbingNothingToSynthesize)
    json(res, 202, launchSynthesis(project, selected, false))
  })

  // ---- 预听 ----

  server.post('/api/dubbings/:id/preview', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    const body = await readJsonObject(req)
    const from = body.from
    if (typeof from !== 'number' || !Number.isFinite(from) || from < 0) {
      throw invalidParameter('from 必须是不小于 0 的数字')
    }
    if (from >= project.duration) throw invalidParameter('from 超过了视频时长', { from, duration: project.duration })
    let seconds = 30
    if (body.seconds !== undefined) {
      if (typeof body.seconds !== 'number' || !Number.isFinite(body.seconds) || body.seconds <= 0) {
        throw invalidParameter('seconds 必须是正数')
      }
      seconds = Math.min(body.seconds, 120)
    }
    const lines = store
      .exportLines(project)
      .filter((line) => line.start < from + seconds && line.start + line.duration > from)
    const output = join(store.tmp, `preview-${randomUUID()}.wav`)
    await mkdir(store.tmp, { recursive: true })
    try {
      await runFfmpeg(media, previewArgs({
        video: store.videoPath(id),
        lines,
        from,
        seconds,
        duration: project.duration,
        hasAudio: project.has_audio === 1 && dubbingMaterialFacts[project.material as DubbingMaterial].hasVideo,
        output,
      }), {
        signal: AbortSignal.timeout(10 * 60_000),
        duration: seconds,
        progress: () => undefined,
        log: () => undefined,
      })
      const data = await readFile(output)
      res.status = 200
      res.headers.set('content-type', 'audio/wav')
      res.headers.set('cache-control', 'no-cache')
      res.bytes(data)
    } finally {
      await rm(output, { force: true })
    }
  })

  // ---- 导出 ----

  server.get('/api/dubbings/:id/exports', async (req, res) => {
    const id = idOf(req)
    if (!store.findProject(id)) throw notFound()
    json(res, 200, store.listExports(id))
  })

  server.post('/api/dubbings/:id/exports', async (req, res) => {
    const id = idOf(req)
    const project = store.findProject(id)
    if (!project) throw notFound()
    const body = await readOptionalObject(req)
    let originalVolume = 1
    if (body.originalVolume !== undefined) {
      if (typeof body.originalVolume !== 'number' || !Number.isFinite(body.originalVolume) || body.originalVolume < 0 || body.originalVolume > 2) {
        throw invalidParameter('originalVolume 必须在 0 到 2 之间')
      }
      originalVolume = body.originalVolume
    }
    if (body.allowIncomplete !== undefined && typeof body.allowIncomplete !== 'boolean') {
      throw AppError.badRequest('allowIncomplete 必须是 true 或 false')
    }
    const allowIncomplete = body.allowIncomplete === true

    const tasks = activeTasks(id)
    if (tasks.length) {
      throw AppError.conflict('这个工程已经有合成或导出任务在跑，等它结束再导出', ErrorCodes.dubbingBusy, {
        taskId: tasks[0]!.id,
        tasks: tasks.map((task) => task.id),
      })
    }
    const incomplete = store.allLines(project).filter(
      (line) => line.voice !== silentVoiceSource && line.state !== 'ready',
    )
    if (incomplete.length && !allowIncomplete) {
      throw AppError.conflict('还有句子不能出声，确认后可以照常导出', ErrorCodes.dubbingLinesNotReady, {
        count: incomplete.length,
        lines: incomplete.map((line) => ({ id: line.id, index: line.index, state: line.state })),
      })
    }

    const record = store.createExport({ dubbingId: id, originalVolume, allowIncomplete })
    const task = ctx.task.enqueue<ExportPayload>({
      type: 'export',
      target: { type: 'dubbing-export', id: record.id },
      belongsTo: { type: 'dubbing', id },
      uses: [{ type: 'dubbing', id }],
      // 音频和文稿工程没有画面，不做成片这一步。
      steps: dubbingMaterialFacts[project.material as DubbingMaterial].hasVideo
        ? exportSteps
        : exportSteps.filter((step) => step.id !== 'video'),
      payload: { exportId: record.id },
    })
    store.setExportTask(record.id, task.id)
    json(res, 202, store.getExport(record.id))
  })

  server.get('/api/dubbings/:id/exports/:exportId', async (req, res) => {
    const id = idOf(req)
    if (!store.findProject(id)) throw notFound()
    const exportId = idOf({ params: { id: (req.params as { exportId: string }).exportId } }, exportNotFound)
    const row = store.findExport(exportId)
    if (!row || row.dubbing_id !== id) throw exportNotFound()
    json(res, 200, store.getExport(exportId))
  })

  server.get('/api/dubbings/:id/exports/:exportId/download', async (req, res) => {
    const id = idOf(req)
    const exportId = idOf({ params: { id: (req.params as { exportId: string }).exportId } }, exportNotFound)
    const row = store.findExport(exportId)
    if (!row || row.dubbing_id !== id) throw exportNotFound()
    const record = store.getExport(exportId)!
    if (record.status !== 'succeeded' || !record.files) {
      throw AppError.conflict('导出还没完成，等任务成功后再下载', ErrorCodes.dubbingExportNotReady, {
        status: record.status,
        taskId: record.taskId,
      })
    }
    const kindRaw = req.query.get('kind')
    const kind = kindRaw === 'video' || kindRaw === 'audio' || kindRaw === 'subtitle' ? kindRaw : null
    if (!kind) throw AppError.badRequest('kind 只能是 video、audio 或 subtitle')
    const file = store.exportFilePath(row, kind)
    if (!file) throw AppError.notFound('导出文件不在了', ErrorCodes.dubbingFileMissing)
    let data: Buffer
    try {
      data = await readFile(file)
    } catch {
      throw AppError.notFound('导出文件不在了', ErrorCodes.dubbingFileMissing)
    }
    const fileInfo = record.files.find((item) => item.kind === kind)!
    const mediaType = kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/wav' : 'text/plain; charset=utf-8'
    res.status = 200
    res.headers.set('content-type', mediaType)
    res.headers.set(
      'content-disposition',
      `attachment; filename="${kind}.${kind === 'video' ? 'mp4' : kind === 'audio' ? 'wav' : 'srt'}"; filename*=UTF-8''${encodeURIComponent(fileInfo.name)}`,
    )
    res.bytes(data)
  })
}
