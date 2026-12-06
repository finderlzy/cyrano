// RVC 模型的接口：按角色列出、读取、导入外部权重（可带索引）、删除。
// 导入先把上传存成临时文件，交 RVC 适配检查兼容后再登记；不管成败临时文件都删掉。
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from 'cordis'
import type { Request } from '@cordisjs/plugin-server'
import { ErrorCodes } from '@cyrano/shared'
import { AppError, json, noContent, readJsonObject } from '@cyrano/server-util'
import type { RvcModelStore } from './store'

function modelId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) {
    throw AppError.notFound('RVC 模型不存在', ErrorCodes.rvcModelNotFound)
  }
  return id
}

function characterId(raw: FormDataEntryValue | null): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw AppError.badRequest('characterId 必须是正整数')
  }
  return Number(raw)
}

function queryCharacterId(query: URLSearchParams): number {
  const raw = query.get('characterId')
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw AppError.badRequest('characterId 必须是正整数')
  }
  return Number(raw)
}

function isFile(value: FormDataEntryValue | null): value is File {
  return typeof value === 'object' && value !== null && typeof (value as File).stream === 'function'
}

async function readForm(req: Request): Promise<FormData> {
  if (!(req.headers.get('content-type') ?? '').includes('multipart/form-data')) {
    throw AppError.badRequest('请求必须是表单（multipart/form-data）')
  }
  try {
    return await req.formData()
  } catch {
    throw AppError.badRequest('表单内容无法解析')
  }
}

async function saveUpload(file: File, tmpDir: string): Promise<string> {
  await mkdir(tmpDir, { recursive: true })
  const suffix = extname(file.name).toLowerCase().replace(/[^.a-z0-9]/g, '')
  const path = join(tmpDir, `${randomUUID()}${suffix}`)
  try {
    await pipeline(Readable.fromWeb(file.stream() as never), createWriteStream(path))
    return path
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
}

export function registerRoutes(ctx: Context, store: RvcModelStore): void {
  const server = ctx.server

  server.get('/api/rvc/models', async (req, res) => {
    const ownerId = queryCharacterId(req.query)
    if (!ctx.character.getCharacter(ownerId)) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    json(res, 200, store.listModels(ownerId))
  })

  server.get('/api/rvc/models/:id', async (req, res) => {
    const model = store.getModel(modelId(req))
    if (!model) throw AppError.notFound('RVC 模型不存在', ErrorCodes.rvcModelNotFound)
    json(res, 200, model)
  })

  server.post('/api/rvc/models/import', async (req, res) => {
    const form = await readForm(req)
    const ownerId = characterId(form.get('characterId'))
    if (!ctx.character.getCharacter(ownerId)) {
      throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    }
    const name = form.get('name')
    if (typeof name !== 'string' || !name.trim()) throw AppError.badRequest('name 不能为空')
    const weights = form.get('file')
    const index = form.get('index')
    if (!isFile(weights) || !weights.name.toLowerCase().endsWith('.pth')) {
      throw AppError.badRequest('file 必须是 .pth 权重文件')
    }
    if (index !== null && (!isFile(index) || !index.name.toLowerCase().endsWith('.index'))) {
      throw AppError.badRequest('index 必须是 .index 索引文件')
    }
    let tempWeights: string | null = null
    let tempIndex: string | null = null
    try {
      tempWeights = await saveUpload(weights, store.tmpDir)
      if (index) tempIndex = await saveUpload(index, store.tmpDir)
      await ctx.rvc.inspectModel(tempWeights)
      const model = await store.registerModel(ownerId, {
        name: name.trim(),
        weights: tempWeights,
        index: tempIndex,
        source: 'imported',
      })
      json(res, 201, model)
    } finally {
      await Promise.all([
        ...(tempWeights ? [rm(tempWeights, { force: true })] : []),
        ...(tempIndex ? [rm(tempIndex, { force: true })] : []),
      ])
    }
  })

  server.patch('/api/rvc/models/:id', async (req, res) => {
    const id = modelId(req)
    if (!store.getModel(id)) throw AppError.notFound('RVC 模型不存在', ErrorCodes.rvcModelNotFound)
    const body = await readJsonObject(req)
    const { name, isDefault } = body
    if (name === undefined && isDefault === undefined) throw AppError.badRequest('至少要给 name 或 isDefault')
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw AppError.badRequest('name 不能为空')
    if (isDefault !== undefined && typeof isDefault !== 'boolean') throw AppError.badRequest('isDefault 必须是布尔值')
    json(res, 200, store.update(id, { name: name === undefined ? undefined : (name as string).trim(), isDefault }))
  })

  server.delete('/api/rvc/models/:id', async (req, res) => {
    const id = modelId(req)
    const model = store.getModel(id)
    if (!model) throw AppError.notFound('RVC 模型不存在', ErrorCodes.rvcModelNotFound)
    const users = ctx.task.usersOf({ type: 'rvc-model', id })
    if (users.length) {
      throw AppError.conflict('模型正被推理任务使用，等任务结束或取消后再删除', ErrorCodes.resourceInUse, {
        resource: { type: 'rvc-model', id },
        tasks: users.map((task) => task.id),
      })
    }
    await store.removeModel(id)
    noContent(res)
  })
}
