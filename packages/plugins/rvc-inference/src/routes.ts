// RVC 推理的接口：上传音频发起变声、列出、读取、取回音频、删除。
// 发起前在宿主量好输入时长（读不出就拒绝），变声本身排进任务队列交给计算容器。
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from 'cordis'
import type { Request } from '@cordisjs/plugin-server'
import {
  ErrorCodes,
  rvcPitchMethods,
  type RvcPitchMethod,
} from '@cyrano/shared'
import { AppError, json, noContent, parsePagination } from '@cyrano/server-util'
import { InvalidMediaError, probeMediaDuration, type MediaTools } from '@cyrano/server-util/media'
import type { RvcInferenceStore } from './store'
import { parsePitchShift } from './pitch'
import { rvcInferenceTask, type RvcInferencePayload } from './task'

function notFound(): AppError {
  return AppError.notFound('RVC 推理记录不存在', ErrorCodes.rvcInferenceNotFound)
}

function inferenceId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw notFound()
  return id
}

function requiredId(value: FormDataEntryValue | null, name: string): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw AppError.badRequest(`${name} 必须是正整数`)
  }
  return Number(value)
}

function queryId(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw AppError.badRequest(`${name} 必须是正整数`)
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

function pitchMethod(value: FormDataEntryValue | null): RvcPitchMethod {
  if (value === null || value === '') return 'rmvpe'
  if (typeof value !== 'string') throw AppError.badRequest('pitchMethod 必须是字符串')
  if (!(rvcPitchMethods as readonly string[]).includes(value)) {
    throw new AppError(422, ErrorCodes.invalidParameter, 'pitchMethod 只能是 rmvpe 或 harvest', {
      name: 'pitchMethod',
      value,
      allowed: [...rvcPitchMethods],
    })
  }
  return value as RvcPitchMethod
}

export function registerRoutes(ctx: Context, store: RvcInferenceStore, media: MediaTools): void {
  const server = ctx.server
  ctx.task.define(rvcInferenceTask(ctx, store))

  server.post('/api/rvc/inferences', async (req, res) => {
    if (!ctx.compute.available('rvc')) {
      throw AppError.conflict('RVC 环境尚未就绪', ErrorCodes.environmentNotReady)
    }
    const form = await readForm(req)
    const characterId = requiredId(form.get('characterId'), 'characterId')
    const modelId = requiredId(form.get('modelId'), 'modelId')
    const character = ctx.character.getCharacter(characterId)
    if (!character) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    const model = ctx.rvcModel.getModel(modelId)
    if (!model) throw AppError.notFound('RVC 模型不存在', ErrorCodes.rvcModelNotFound)
    if (model.characterId !== characterId) {
      throw new AppError(422, ErrorCodes.notOwnedByCharacter, `模型 ${modelId} 不属于角色 ${characterId}`, {
        id: modelId,
        characterId,
      })
    }
    const file = form.get('file')
    if (!isFile(file) || !file.name) throw AppError.badRequest('file 必须是音频文件')
    const method = pitchMethod(form.get('pitchMethod'))
    const shift = parsePitchShift(form.get('pitchShift'))
    const temp = await saveUpload(file, store.tmpDir)
    try {
      let duration: number
      try {
        duration = await probeMediaDuration(temp, media)
      } catch (error) {
        if (error instanceof InvalidMediaError) {
          throw new AppError(422, ErrorCodes.rvcAudioInvalid, '输入音频不可读或没有音轨')
        }
        throw error
      }
      const record = await store.create({
        characterId,
        modelId,
        inputFile: temp,
        inputName: file.name,
        duration,
        pitchMethod: method,
        pitchShift: shift,
        modelPitchMedian: model.pitchMedian,
      })
      let taskId: number
      try {
        taskId = ctx.task.enqueue<RvcInferencePayload>({
          type: 'rvc-inference',
          target: { type: 'rvc-inference', id: record.id },
          belongsTo: { type: 'character', id: characterId },
          uses: [
            { type: 'character', id: characterId },
            { type: 'rvc-model', id: modelId },
          ],
          steps: [{ id: 'convert', name: 'RVC 变声' }],
          payload: { inferenceId: record.id },
        }).id
      } catch (error) {
        await store.remove(record.id)
        throw error
      }
      store.setTask(record.id, taskId)
      json(res, 202, store.get(record.id))
    } finally {
      await rm(temp, { force: true })
    }
  })

  server.get('/api/rvc/inferences', async (req, res) => {
    const { page, size } = parsePagination(req.query)
    json(res, 200, store.list({ page, size, characterId: queryId(req.query, 'characterId') }))
  })

  server.get('/api/rvc/inferences/:id', async (req, res) => {
    const record = store.get(inferenceId(req))
    if (!record) throw notFound()
    json(res, 200, record)
  })

  server.get('/api/rvc/inferences/:id/audio', async (req, res) => {
    const id = inferenceId(req)
    const record = store.get(id)
    if (!record) throw notFound()
    const path = store.audioPath(id)
    if (record.status !== 'succeeded' || !path) {
      throw AppError.conflict('任务还没有成功，等变声完成后再取音频', ErrorCodes.rvcInferenceAudioNotReady, {
        status: record.status,
        taskId: record.taskId,
      })
    }
    let data: Buffer
    try {
      data = await readFile(path)
    } catch {
      throw AppError.notFound('变声音频文件已经不在了', ErrorCodes.rvcInferenceAudioMissing)
    }
    res.status = 200
    res.headers.set('content-type', 'audio/wav')
    res.headers.set('cache-control', 'no-cache')
    res.bytes(data)
  })

  server.delete('/api/rvc/inferences/:id', async (req, res) => {
    const id = inferenceId(req)
    if (!store.get(id)) throw notFound()
    const users = ctx.task.usersOf({ type: 'rvc-inference', id })
    if (users.length) {
      throw AppError.conflict('推理还在排队或进行中，等任务结束或取消后再删除', ErrorCodes.resourceInUse, {
        resource: { type: 'rvc-inference', id },
        tasks: users.map((task) => task.id),
      })
    }
    await store.remove(id)
    noContent(res)
  })
}
