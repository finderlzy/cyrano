// 数据集插件的接口，对应 docs/api.md 第 5 节。这里只管请求的解析和校验、响应的形状。
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from 'cordis'
import type { Request } from '@cordisjs/plugin-server'
import { ErrorCodes, type Dataset } from '@cyrano/shared'
import { AppError, json, noContent, parsePagination, readJsonObject } from '@cyrano/server-util'
import type { MediaTools } from '@cyrano/server-util/media'
import { InvalidMediaError, probeMedia, toWav } from './media'
import type { PreprocessPayload } from './pipeline'
import type { ReRecognizePayload } from './recognize'
import type { StepRegistry } from './steps'
import type { DatasetStore, MaterialInput } from './store'
import { readWavStats } from './wav'

type Fields = Record<string, unknown>

function parseId(raw: string | undefined, notFound: () => AppError): number {
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw notFound()
  return id
}

const datasetNotFound = () => AppError.notFound('数据集不存在', ErrorCodes.datasetNotFound)
const materialNotFound = () => AppError.notFound('素材不存在', ErrorCodes.materialNotFound)
const sliceNotFound = () => AppError.notFound('切片不存在', ErrorCodes.sliceNotFound)
const idOf = (req: { params: unknown }) => (req.params as { id: string }).id

function optionalBoolean(query: URLSearchParams, name: string): boolean | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw AppError.badRequest(`${name} 只能是 true 或 false`)
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

// 请求体可以为空；有内容就必须是 JSON 对象。
async function optionalBody(req: Request): Promise<Fields> {
  const text = (await req.text()).trim()
  if (!text) return {}
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw AppError.badRequest('请求体不是合法的 JSON', ErrorCodes.invalidJson)
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw AppError.badRequest('请求体必须是 JSON 对象')
  return body as Fields
}

// 导入的已清洗音频只做识别这一步。
const RECOGNIZE_STEP = 'asr'

// 不清洗直接用的素材，单份不能超过这么长（秒）：再长的不适合当训练切片。
const MAX_DIRECT_SECONDS = 30

function isFile(value: unknown): value is File {
  return typeof value === 'object' && value !== null && typeof (value as File).stream === 'function'
}

export interface RouteDeps {
  store: DatasetStore
  registry: StepRegistry
  media: MediaTools
}

export function registerRoutes(ctx: Context, { store, registry, media }: RouteDeps): void {
  const server = ctx.server

  // 正被排队或运行中的任务使用（清洗、训练）就不能改、不能删。
  const ensureIdle = (id: number, what: string) => {
    const users = ctx.task.usersOf({ type: 'dataset', id })
    if (users.length) {
      throw AppError.conflict(`${what}：数据集正被任务使用，等任务结束或取消后再试`, ErrorCodes.resourceInUse, {
        resource: { type: 'dataset', id },
        tasks: users.map((task) => task.id),
      })
    }
  }

  // 读取上传的表单里所有 file 字段，落到临时目录并量时长。
  // 任何一份读不出声音，整次上传都不生效（已落地的临时文件全删）。
  const receiveFiles = async (
    req: Request,
  ): Promise<{ inputs: MaterialInput[]; form: FormData; cleanup(): Promise<void> }> => {
    const type = req.headers.get('content-type') ?? ''
    if (!type.includes('multipart/form-data')) throw AppError.badRequest('请求必须是表单（multipart/form-data）')
    let form: FormData
    try {
      form = await req.formData()
    } catch {
      throw AppError.badRequest('表单内容无法解析')
    }
    const files = form.getAll('file')
    if (!files.length || !files.every(isFile)) throw AppError.badRequest('file 必须是音频或视频文件，至少带一个')
    await mkdir(store.tmpDir, { recursive: true })
    const inputs: MaterialInput[] = []
    const cleanup = async () => {
      await Promise.all(inputs.map((input) => rm(input.file, { force: true })))
    }
    try {
      for (const upload of files as File[]) {
        const ext = extname(upload.name).toLowerCase().replace(/[^.a-z0-9]/g, '')
        const tmp = join(store.tmpDir, `${randomUUID()}${ext}`)
        // 先登记再写：写到一半出错，cleanup 也能把半个文件删掉。
        const input: MaterialInput = { file: tmp, name: upload.name || `素材${ext}`, size: 0, duration: 0 }
        inputs.push(input)
        await pipeline(Readable.fromWeb(upload.stream() as never), createWriteStream(tmp))
        try {
          input.duration = Number((await probeMedia(tmp, media)).toFixed(3))
        } catch (error) {
          if (error instanceof InvalidMediaError) {
            throw new AppError(422, ErrorCodes.invalidAudio, `读不出“${input.name}”里的声音：${error.message}`, { name: input.name })
          }
          throw error
        }
        input.size = (await stat(tmp)).size
      }
    } catch (error) {
      await cleanup()
      throw error
    }
    return { inputs, form, cleanup }
  }

  // 逐份转成 WAV 放进 scratch（文件名是序号），并确认是支持的格式；遇到第一份不合格的就停，说出是哪个文件。
  const checkWavs = async (scratch: string, items: Array<{ path: string; name: string }>) => {
    await mkdir(scratch, { recursive: true })
    for (const [index, item] of items.entries()) {
      const wav = join(scratch, `${index}.wav`)
      await toWav(item.path, wav, media)
      const stats = readWavStats(await readFile(wav))
      if (!stats || stats.duration <= 0) {
        throw new AppError(422, ErrorCodes.invalidAudio, `“${item.name}”的格式暂不支持，请先转成 16 位的 WAV 再导入`, { name: item.name })
      }
    }
  }

  // 已经检查好的 WAV 变成这一批素材的切片或识别任务。给变声用的直接成为已校对的切片（201），给 TTS 用的排一个只有识别的任务（202）。
  const finishCleaned = async (
    res: Parameters<typeof json>[0],
    dataset: Dataset,
    purpose: 'tts' | 'conversion',
    materialIds: number[],
    scratch: string,
  ) => {
    if (purpose === 'conversion') {
      // 切片按文件名开头的素材编号认主；序号和编号可能重叠，所以改名到另一个目录，免得互相覆盖。
      const named = join(scratch, 'named')
      await mkdir(named, { recursive: true })
      for (const [index, materialId] of materialIds.entries()) await rename(join(scratch, `${index}.wav`), join(named, `${materialId}.wav`))
      await store.appendSlices(dataset.id, named, {}, materialIds, { reviewed: true })
      json(res, 201, store.require(dataset.id))
      return
    }
    await store.clearPreprocess(dataset.id)
    const task = ctx.task.enqueue<PreprocessPayload>({
      type: 'preprocess',
      target: { type: 'dataset', id: dataset.id },
      belongsTo: { type: 'character', id: dataset.characterId },
      uses: [{ type: 'character', id: dataset.characterId }],
      steps: [{ id: RECOGNIZE_STEP, name: registry.list().find((item) => item.id === RECOGNIZE_STEP)!.title }],
      payload: { datasetId: dataset.id, materialIds },
    })
    store.setTask(dataset.id, task.id)
    json(res, 202, store.require(dataset.id))
  }

  // ---- 数据集 ----

  server.get('/api/datasets', async (req, res) => {
    const raw = req.query.get('characterId')
    if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1) throw AppError.badRequest('characterId 必须是正整数')
    const characterId = Number(raw)
    if (!ctx.character.getCharacter(characterId)) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    // 数据集插件关着时建的角色没有数据集，这里顺手补上。
    json(res, 200, store.ensureFor(characterId))
  })

  server.get('/api/datasets/:id', async (req, res) => {
    json(res, 200, store.require(parseId(idOf(req), datasetNotFound)))
  })

  // 修改“用户声明素材已经切好”：设为 true 后发起清洗自动跳过切片，设回 false 就是撤回。
  server.patch('/api/datasets/:id', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    const body = await readJsonObject(req)
    if (typeof body.presliced !== 'boolean') throw AppError.badRequest('presliced 必须是 true 或 false')
    ensureIdle(id, '不能修改数据集')
    json(res, 200, store.setPresliced(id, body.presliced))
  })

  server.delete('/api/datasets/:id', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    ensureIdle(id, '不能删除')
    const { removed, created } = await store.replaceWithEmpty(id)
    // 训练插件据此清掉它的训练中间产物；训练出的模型在 GSV 那里，不受影响。
    await ctx.parallel('dataset/deleted', removed)
    json(res, 200, created)
  })

  // ---- 素材 ----

  server.get('/api/datasets/:id/materials', async (req, res) => {
    json(res, 200, store.listMaterials(parseId(idOf(req), datasetNotFound)))
  })

  server.post('/api/datasets/:id/materials', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    ensureIdle(id, '不能新增素材')
    const { inputs, cleanup } = await receiveFiles(req)
    try {
      // 量时长期间任务可能已经开始，存之前再看一眼。
      ensureIdle(id, '不能新增素材')
      json(res, 201, await store.addMaterials(id, inputs))
    } finally {
      await cleanup()
    }
  })

  server.put('/api/datasets/:id/materials', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    ensureIdle(id, '不能更换素材')
    const { inputs, cleanup } = await receiveFiles(req)
    try {
      ensureIdle(id, '不能更换素材')
      json(res, 200, await store.replaceMaterials(id, inputs))
    } finally {
      await cleanup()
    }
  })

  server.delete('/api/materials/:id', async (req, res) => {
    const id = parseId(idOf(req), materialNotFound)
    const material = store.findMaterial(id)
    if (!material) throw materialNotFound()
    ensureIdle(material.dataset_id, '不能删除素材')
    await store.removeMaterial(id)
    noContent(res)
  })

  // ---- 清洗 ----

  server.get('/api/preprocess/steps', async (_req, res) => {
    json(res, 200, registry.list())
  })

  server.post('/api/datasets/:id/preprocess', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    const dataset = store.require(id)
    const body = await optionalBody(req)
    const skip = body.skip ?? []
    if (!Array.isArray(skip) || skip.some((item) => typeof item !== 'string')) {
      throw AppError.badRequest('skip 必须是步骤编号的数组')
    }
    const available = registry.list()
    for (const stepId of skip as string[]) {
      const step = available.find((item) => item.id === stepId)
      if (!step) {
        throw new AppError(422, ErrorCodes.unknownPreprocessStep, `没有这个清洗步骤：${stepId}`, {
          step: stepId,
          available: available.map((item) => item.id),
        })
      }
      if (!step.skippable) {
        throw new AppError(422, ErrorCodes.preprocessStepRequired, `“${step.title}”这一步不能跳过`, { step: stepId })
      }
    }
    ensureIdle(id, '不能发起清洗')
    if (!dataset.materialCount) throw AppError.conflict('还没有上传素材', ErrorCodes.datasetNoMaterials)
    const materialIds = store.pendingMaterialIds(id)
    if (!materialIds.length) {
      throw AppError.conflict('素材都已经清洗过了，没有需要清洗的新素材', ErrorCodes.datasetNothingToPreprocess)
    }
    // 用户声明素材已经切好时，发起清洗自动去掉切片这一步，不用前端再传。
    const skipped = dataset.presliced ? [...new Set([...(skip as string[]), 'slice'])] : (skip as string[])
    const steps = available.filter((item) => !skipped.includes(item.id))
    if (!steps.length) throw AppError.conflict('没有可用的清洗步骤，请先启用清洗步骤插件', ErrorCodes.noPreprocessSteps)

    // 重新发起是新任务，从头做：之前任务留下的中间结果不再用。
    await store.clearPreprocess(id)
    const task = ctx.task.enqueue<PreprocessPayload>({
      type: 'preprocess',
      target: { type: 'dataset', id },
      belongsTo: { type: 'character', id: dataset.characterId },
      // 清洗期间角色不能删。
      uses: [{ type: 'character', id: dataset.characterId }],
      steps: steps.map((item) => ({ id: item.id, name: item.title })),
      // 只清洗此刻还没清洗过的素材；任务重试时仍是这一批。
      payload: { datasetId: id, materialIds },
    })
    store.setTask(id, task.id)
    json(res, 202, store.require(id))
  })

  // 在最近一次失败或取消的清洗任务上去掉一个没做完的步骤，再接着做。
  server.post('/api/datasets/:id/preprocess/skip', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    const dataset = store.require(id)
    const body = await optionalBody(req)
    if (typeof body.step !== 'string' || !body.step) throw AppError.badRequest('step 必须是要跳过的步骤编号')
    const task = dataset.taskId === null ? undefined : ctx.task.get(dataset.taskId)
    if (!task || (task.status !== 'failed' && task.status !== 'cancelled')) {
      throw AppError.conflict('没有可以继续的清洗：最近一次清洗没有失败或取消', ErrorCodes.taskNotRetryable)
    }
    const open = task.steps.filter((item) => item.status !== 'done')
    if (!open.some((item) => item.id === body.step)) {
      throw new AppError(422, ErrorCodes.unknownPreprocessStep, `这次清洗里没有还没做完的步骤“${body.step}”`, {
        step: body.step,
        available: open.map((item) => item.id),
      })
    }
    const provider = registry.list().find((item) => item.id === body.step)
    if (!provider?.skippable || task.steps.at(-1)?.id === body.step) {
      throw new AppError(422, ErrorCodes.preprocessStepRequired, `“${provider?.title ?? body.step}”这一步不能跳过`, { step: body.step })
    }
    ensureIdle(id, '不能继续清洗')
    ctx.task.dropStep(task.id, body.step)
    ctx.task.retry(task.id)
    json(res, 202, store.require(id))
  })

  // 导入已清洗好的音频：每份成为一份素材，不走常规清洗。
  // 给 TTS 用的只做识别（任务），给变声用的直接成为已校对、没有文本的切片。
  server.post('/api/datasets/:id/imports', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    const dataset = store.require(id)
    ensureIdle(id, '不能导入')
    const { inputs, form, cleanup } = await receiveFiles(req)
    const scratch = join(store.tmpDir, randomUUID())
    try {
      const purpose = form.get('purpose')
      if (purpose !== 'tts' && purpose !== 'conversion') throw AppError.badRequest('purpose 必须是 tts 或 conversion')
      if (purpose === 'tts' && !registry.list().some((item) => item.id === RECOGNIZE_STEP)) {
        throw AppError.conflict('语音识别这一步所在的插件没有启用', ErrorCodes.preprocessStepUnavailable, { step: RECOGNIZE_STEP })
      }
      // 先转成 WAV 并量一遍：读不了的整次导入都不生效，不留下半截的素材。
      await checkWavs(scratch, inputs.map((input) => ({ path: input.file, name: input.name })))
      ensureIdle(id, '不能导入')
      const added = await store.addMaterials(id, inputs, { imported: true })
      await finishCleaned(res, dataset, purpose, added.map((material) => material.id), scratch)
    } finally {
      await rm(scratch, { recursive: true, force: true })
      await cleanup()
    }
  })

  // 不清洗，直接用这些素材：还没清洗的素材直接成为切片，规则同导入已清洗好的音频。
  // 单份超过 30 秒的不适合当切片，整个操作拒绝；素材早已在库里，所以只加一次版本号、不移动文件。
  server.post('/api/datasets/:id/use-materials', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    const dataset = store.require(id)
    const body = await readJsonObject(req)
    const purpose = body.purpose
    if (purpose !== 'tts' && purpose !== 'conversion') throw AppError.badRequest('purpose 必须是 tts 或 conversion')
    ensureIdle(id, '不能直接使用素材')
    if (!dataset.materialCount) throw AppError.conflict('还没有上传素材', ErrorCodes.datasetNoMaterials)
    const pending = store.pendingMaterials(id)
    if (!pending.length) {
      throw AppError.conflict('素材都已经清洗过了，没有需要处理的新素材', ErrorCodes.datasetNothingToPreprocess)
    }
    if (purpose === 'tts' && !registry.list().some((item) => item.id === RECOGNIZE_STEP)) {
      throw AppError.conflict('语音识别这一步所在的插件没有启用', ErrorCodes.preprocessStepUnavailable, { step: RECOGNIZE_STEP })
    }
    const tooLong = pending.filter((material) => material.duration > MAX_DIRECT_SECONDS)
    if (tooLong.length) {
      const files = tooLong.map((material) => material.name)
      throw new AppError(
        422,
        ErrorCodes.materialTooLong,
        `这些素材超过 ${MAX_DIRECT_SECONDS} 秒，不适合直接当训练切片：${files.join('、')}。请走正常清洗`,
        { files, maxSeconds: MAX_DIRECT_SECONDS },
      )
    }
    const scratch = join(store.tmpDir, randomUUID())
    try {
      await checkWavs(scratch, pending)
      ensureIdle(id, '不能直接使用素材')
      store.bumpForUse(id)
      await finishCleaned(res, dataset, purpose, pending.map((material) => material.id), scratch)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  })

  // ---- 校对 ----

  server.get('/api/datasets/:id/slices', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    const { page, size } = parsePagination(req.query)
    const excluded = optionalBoolean(req.query, 'excluded')
    const flagged = optionalBoolean(req.query, 'flagged')
    const reviewed = optionalBoolean(req.query, 'reviewed')
    json(res, 200, store.listSlices(id, { page, size, excluded, flagged, reviewed }))
  })

  server.patch('/api/datasets/:id/slices', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    const body = await readJsonObject(req)
    const ids = body.ids
    if (!Array.isArray(ids) || !ids.length || !ids.every(positiveId)) throw AppError.badRequest('ids 必须是切片编号的数组')
    if (typeof body.excluded !== 'boolean') throw AppError.badRequest('excluded 必须是 true 或 false')
    const missing = (ids as number[]).filter((sliceId) => store.findSlice(sliceId)?.datasetId !== id)
    if (missing.length) {
      throw new AppError(404, ErrorCodes.sliceNotFound, '有切片不在这个数据集里', { sliceIds: missing })
    }
    ensureIdle(id, '不能改切片')
    json(res, 200, store.setExcluded([...new Set(ids as number[])], body.excluded))
  })

  // 一键剔除：这个数据集里所有有质检提示、还没剔除的切片都标成剔除（只打标记，可以恢复）。
  server.post('/api/datasets/:id/slices/exclude-flagged', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    ensureIdle(id, '不能剔除切片')
    json(res, 200, { excluded: store.excludeFlagged(id) })
  })

  // 重新识别：只挑提示里有 text_empty 或 speech_rate、还没剔除的切片，作为任务跑。
  server.post('/api/datasets/:id/slices/re-recognize', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    const dataset = store.require(id)
    ensureIdle(id, '不能重新识别')
    if (!registry.get(RECOGNIZE_STEP)) {
      throw AppError.conflict('语音识别这一步所在的插件没有启用', ErrorCodes.preprocessStepUnavailable, { step: RECOGNIZE_STEP })
    }
    const sliceIds = store.recognizableSlices(id).map((slice) => slice.id)
    if (!sliceIds.length) {
      throw new AppError(409, ErrorCodes.datasetNothingToRecognize, '没有需要重新识别的切片')
    }
    const task = ctx.task.enqueue<ReRecognizePayload>({
      type: 're-recognize',
      target: { type: 'dataset', id },
      belongsTo: { type: 'character', id: dataset.characterId },
      // 重新识别期间角色不能删，切片也不能改。
      uses: [{ type: 'character', id: dataset.characterId }],
      steps: [{ id: 'recognize', name: '重新识别' }],
      payload: { datasetId: id, sliceIds },
    })
    json(res, 202, { taskId: task.id, count: sliceIds.length })
  })

  server.patch('/api/slices/:id', async (req, res) => {
    const id = parseId(idOf(req), sliceNotFound)
    const slice = store.findSlice(id)
    if (!slice) throw sliceNotFound()
    const body = await readJsonObject(req)
    const patch: { text?: string; excluded?: boolean } = {}
    if (body.text !== undefined) {
      if (typeof body.text !== 'string') throw AppError.badRequest('text 必须是字符串')
      patch.text = body.text.trim()
    }
    if (body.excluded !== undefined) {
      if (typeof body.excluded !== 'boolean') throw AppError.badRequest('excluded 必须是 true 或 false')
      patch.excluded = body.excluded
    }
    if (!Object.keys(patch).length) throw AppError.badRequest('要改 text 或 excluded')
    ensureIdle(slice.datasetId, '不能改切片')
    json(res, 200, store.updateSlice(id, patch))
  })

  server.get('/api/slices/:id/audio', async (req, res) => {
    const slice = store.findSlice(parseId(idOf(req), sliceNotFound))
    if (!slice) throw sliceNotFound()
    let data: Buffer
    try {
      data = await readFile(slice.path)
    } catch {
      throw AppError.notFound('切片的文件已经不在了', ErrorCodes.sliceFileMissing)
    }
    res.status = 200
    res.headers.set('content-type', 'audio/wav')
    res.headers.set('cache-control', 'no-cache')
    res.bytes(data)
  })

  server.post('/api/datasets/:id/review/complete', async (req, res) => {
    const id = parseId(idOf(req), datasetNotFound)
    store.require(id)
    ensureIdle(id, '不能确认校对')
    const kept = store.keptSlices(id)
    if (!kept.length) throw AppError.conflict('没有留下可以训练的切片', ErrorCodes.datasetNoSlices)
    // 文本为空的切片会让特征提取出错，要么补上文本，要么剔除。
    // 只看这次要标成已校对的（导入给变声用的切片没有文本，但已经算校对过）。
    const empty = kept.filter((slice) => !slice.reviewed && !slice.text.trim()).map((slice) => slice.id)
    if (empty.length) {
      throw new AppError(422, ErrorCodes.sliceTextEmpty, `有 ${empty.length} 段切片的文本为空，请补上或剔除`, {
        sliceIds: empty,
      })
    }
    store.markAllReviewed(id)
    json(res, 200, store.require(id))
  })
}
