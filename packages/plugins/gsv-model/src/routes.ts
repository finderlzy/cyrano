// GSV 模型与参考音频的接口，对应 docs/api.md 第 6 节。
// 这里只管请求的解析和校验、响应的形状；业务逻辑在 GsvModelStore。
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from 'cordis'
import type { Request } from '@cordisjs/plugin-server'
import { ErrorCodes, type Language, type SliceSource } from '@cyrano/shared'
import { AppError, json, noContent, readJsonObject } from '@cyrano/server-util'
import { audioMediaType } from './audio'
import { GsvModelStore, invalidLanguage, isLanguage } from './store'

type Fields = Record<string, unknown>

// 编号不合法和资源不存在，对调用方是一回事，都按 404。
function parseId(req: { params: unknown }, code: string, what: string): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw AppError.notFound(`${what}不存在`, code)
  return id
}

const referenceId = (req: { params: unknown }) => parseId(req, ErrorCodes.referenceNotFound, '参考音频')
const modelId = (req: { params: unknown }) => parseId(req, ErrorCodes.modelNotFound, '模型')

// 查询参数里必填的 characterId：不合法 400，角色不存在由各处的 requireCharacter 报 404。
function queryCharacterId(query: URLSearchParams): number {
  const raw = query.get('characterId')
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw AppError.badRequest('characterId 必须是正整数')
  }
  return Number(raw)
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw AppError.badRequest(`${field} 必须是正整数`)
  }
  return value
}

function formCharacterId(form: FormData): number {
  const raw = form.get('characterId')
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw AppError.badRequest('characterId 必须是正整数')
  }
  return Number(raw)
}

// 可选的字符串字段：没写返回 undefined，写了但不是字符串返回 400。
function optionalString(body: Fields, field: string): string | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw AppError.badRequest(`${field} 必须是字符串`)
  return value
}

// 可选的布尔字段：没写返回 undefined，写了但不是布尔值返回 400。
function optionalBoolean(body: Fields, field: string): boolean | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw AppError.badRequest(`${field} 必须是布尔值`)
  return value
}

function requiredName(body: Fields): string {
  const name = body.name
  if (typeof name !== 'string' || !name.trim()) throw AppError.badRequest('name 不能为空')
  return name.trim()
}

// 语言：没写返回 undefined，不是字符串 400，不认识 422。
function optionalLanguage(body: Fields): Language | undefined {
  const value = optionalString(body, 'language')
  if (value === undefined) return undefined
  if (!isLanguage(value)) throw invalidLanguage()
  return value
}

/** 上传的文件落到临时目录，返回路径；调用方用完负责删。 */
async function saveUpload(file: File, tmpDir: string): Promise<string> {
  await mkdir(tmpDir, { recursive: true })
  const ext = extname(file.name).toLowerCase().replace(/[^.a-z0-9]/g, '')
  const target = join(tmpDir, `${randomUUID()}${ext}`)
  await pipeline(Readable.fromWeb(file.stream() as never), createWriteStream(target))
  return target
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

export interface RouteDeps {
  store: GsvModelStore
  /** 取当前的切片来源；数据集插件没开就是 undefined。 */
  sliceSource(): SliceSource | undefined
}

export function registerRoutes(ctx: Context, { store, sliceSource }: RouteDeps): void {
  const server = ctx.server

  // ---- 参考音频 ----

  server.get('/api/gsv/references', async (req, res) => {
    json(res, 200, store.listReferences(queryCharacterId(req.query)))
  })

  server.post('/api/gsv/references', async (req, res) => {
    const type = req.headers.get('content-type') ?? ''

    // 来源一：上传音频文件并填写参考文本。
    if (type.includes('multipart/form-data')) {
      const form = await readForm(req)
      const characterId = formCharacterId(form)
      store.requireCharacter(characterId)
      const file = form.get('file')
      if (!isFile(file)) throw AppError.badRequest('file 必须是音频文件')
      if (form.has('sliceId')) throw AppError.badRequest('上传文件和指定切片只能二选一')
      const text = form.get('text')
      const language = form.get('language')
      const note = form.get('note')
      let checked: Language | undefined
      if (typeof language === 'string' && language) {
        if (!isLanguage(language)) throw invalidLanguage()
        checked = language
      }
      const tmp = await saveUpload(file, store.tmpDir)
      try {
        const reference = await store.addReference(characterId, {
          file: tmp,
          text: typeof text === 'string' ? text : '',
          language: checked,
          note: typeof note === 'string' ? note : undefined,
          transfer: 'move',
        })
        json(res, 201, reference)
      } finally {
        await rm(tmp, { force: true })
      }
      return
    }

    // 来源二：指定一个已校对的切片编号，由数据集插件给出音频和文本。
    if (type.includes('json')) {
      const body = await readJsonObject(req)
      const characterId = positiveInt(body.characterId, 'characterId')
      store.requireCharacter(characterId)
      const sliceId = body.sliceId
      if (typeof sliceId !== 'number' || !Number.isSafeInteger(sliceId) || sliceId < 1) {
        throw AppError.badRequest('sliceId 必须是正整数；或者改为上传音频文件')
      }
      const source = sliceSource()
      if (!source) {
        throw AppError.conflict('数据集插件没有启用，不能从切片登记', ErrorCodes.pluginDisabled, { plugin: 'dataset' })
      }
      const slice = await source.resolve(sliceId, characterId)
      if (!slice) throw AppError.notFound('切片不存在', ErrorCodes.sliceNotFound)
      const text = optionalString(body, 'text') ?? slice.text
      const language = optionalLanguage(body) ?? slice.language
      json(
        res,
        201,
        await store.addReference(characterId, {
          file: slice.file,
          text,
          language,
          note: optionalString(body, 'note'),
          sliceId,
          transfer: 'copy',
        }),
      )
      return
    }

    throw AppError.badRequest('请求必须是上传音频的表单，或指定切片编号的 JSON')
  })

  server.patch('/api/gsv/references/:id', async (req, res) => {
    const id = referenceId(req)
    store.requireReference(id)
    const body = await readJsonObject(req)
    json(
      res,
      200,
      store.updateReference(id, {
        text: optionalString(body, 'text'),
        language: optionalLanguage(body),
        note: optionalString(body, 'note'),
      }),
    )
  })

  server.delete('/api/gsv/references/:id', async (req, res) => {
    await store.deleteReference(referenceId(req))
    noContent(res)
  })

  server.get('/api/gsv/references/:id/audio', async (req, res) => {
    const reference = store.requireReference(referenceId(req))
    let data: Buffer
    try {
      data = await readFile(reference.path)
    } catch {
      throw AppError.notFound('参考音频的文件已经不在了', ErrorCodes.referenceFileMissing)
    }
    res.status = 200
    res.headers.set('content-type', audioMediaType(data, extname(reference.path)))
    res.headers.set('cache-control', 'no-cache')
    res.bytes(data)
  })

  // ---- 模型 ----

  server.get('/api/gsv/models', async (req, res) => {
    json(res, 200, store.listModels(queryCharacterId(req.query)))
  })

  server.post('/api/gsv/models', async (req, res) => {
    const form = await readForm(req)
    const characterId = formCharacterId(form)
    store.requireCharacter(characterId)
    const name = form.get('name')
    if (typeof name !== 'string' || !name.trim()) throw AppError.badRequest('name 不能为空')
    const gpt = form.get('gpt')
    const sovits = form.get('sovits')
    if (!isFile(gpt) || !isFile(sovits)) throw AppError.badRequest('gpt 和 sovits 都必须是权重文件')
    const note = form.get('note')
    const saved: string[] = []
    try {
      saved.push(await saveUpload(gpt, store.tmpDir))
      saved.push(await saveUpload(sovits, store.tmpDir))
      const model = await store.importModel(characterId, {
        name: name.trim(),
        note: typeof note === 'string' ? note : '',
        gptFile: saved[0]!,
        sovitsFile: saved[1]!,
        transfer: 'move',
      })
      json(res, 201, model)
    } finally {
      await Promise.all(saved.map((file) => rm(file, { force: true })))
    }
  })

  server.patch('/api/gsv/models/:id', async (req, res) => {
    const id = modelId(req)
    store.requireModel(id)
    const body = await readJsonObject(req)
    json(
      res,
      200,
      store.updateModel(id, {
        name: body.name === undefined ? undefined : requiredName(body),
        note: optionalString(body, 'note'),
        isDefault: optionalBoolean(body, 'isDefault'),
      }),
    )
  })

  server.delete('/api/gsv/models/:id', async (req, res) => {
    await store.deleteModel(modelId(req))
    noContent(res)
  })

  // ---- 上次的选择 ----

  server.get('/api/gsv/last-used', async (req, res) => {
    json(res, 200, store.getLastUsed(queryCharacterId(req.query)))
  })
}
