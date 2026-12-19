// 推理接口，对应 docs/api.md 第 8 节。这里只管请求的解析和校验、响应的形状。
import { readFile } from 'node:fs/promises'
import type { Context } from 'cordis'
import {
  detectSynthesisLanguage,
  ErrorCodes,
  inferenceLanguages,
  type InferenceLanguage,
} from '@cyrano/shared'
import { AppError, json, noContent, parsePagination, readJsonObject } from '@cyrano/server-util'
import type { ParamRegistry } from './params'
import { checkReferenceFile, type InferencePayload } from './synthesis'
import type { InferenceStore } from './store'

type Fields = Record<string, unknown>

// 编号不合法和记录不存在，对调用方是一回事，都按 404。
function inferenceId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw notFound()
  return id
}

function notFound(): AppError {
  return AppError.notFound('推理记录不存在', ErrorCodes.inferenceNotFound)
}

function requiredId(body: Fields, field: string): number {
  const value = body[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw AppError.badRequest(`${field} 必须是正整数`)
  }
  return value
}

function requiredText(body: Fields): string {
  const text = body.text
  if (typeof text !== 'string' || !text.trim()) throw AppError.badRequest('text 不能为空')
  return text
}

// 语言：没写返回 undefined，不是字符串 400，不认识 422。
function optionalLanguage(body: Fields): InferenceLanguage | undefined {
  const value = body.language
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw AppError.badRequest('language 必须是字符串')
  if (!(inferenceLanguages as readonly string[]).includes(value)) {
    throw new AppError(422, ErrorCodes.invalidLanguage, '合成语言只能是 zh（中文）、ja（日语）或 auto（自动识别）', {
      allowed: [...inferenceLanguages],
    })
  }
  return value as InferenceLanguage
}

function notOwned(what: string, id: number, characterId: number): AppError {
  return new AppError(422, ErrorCodes.notOwnedByCharacter, `${what} ${id} 不属于角色 ${characterId}`, { id, characterId })
}

export interface RouteDeps {
  store: InferenceStore
  registry: ParamRegistry
}

export function registerRoutes(ctx: Context, { store, registry }: RouteDeps): void {
  const server = ctx.server

  // 写在 /:id 之前，免得 params 被当成编号。
  server.get('/api/gsv/inferences/params', async (_req, res) => {
    json(res, 200, registry.list())
  })

  server.post('/api/gsv/inferences', async (req, res) => {
    const body = await readJsonObject(req)
    const characterId = requiredId(body, 'characterId')
    const modelId = requiredId(body, 'modelId')
    const referenceId = requiredId(body, 'referenceId')
    const text = requiredText(body)
    // 旧的 language 参数仍然接受并校验，但不再参与合成：合成语言按文本自动判断。
    optionalLanguage(body)
    const params = registry.validate(body.params)

    const character = ctx.character.getCharacter(characterId)
    if (!character) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    const model = ctx.gsvModel.getModel(modelId)
    if (!model) throw AppError.notFound('模型不存在', ErrorCodes.modelNotFound)
    if (model.characterId !== characterId) throw notOwned('模型', modelId, characterId)
    const reference = ctx.gsvModel.getReference(referenceId)
    if (!reference) throw AppError.notFound('参考音频不存在', ErrorCodes.referenceNotFound)
    if (reference.characterId !== characterId) throw notOwned('参考音频', referenceId, characterId)
    // 文件缺失在调用 GSV 之前就拦下。
    checkReferenceFile(reference)

    const record = store.create({
      characterId,
      modelId,
      referenceId,
      text,
      // 记录里存自动判断的结果，接口返回的语言和实际合成用的一致。
      language: detectSynthesisLanguage(text),
      params,
    })
    let taskId: number
    try {
      taskId = ctx.task.enqueue<InferencePayload>({
        type: 'inference',
        target: { type: 'inference', id: record.id },
        belongsTo: { type: 'character', id: characterId },
        // 角色、模型、参考音频在合成结束前不能删。
        uses: [
          { type: 'character', id: characterId },
          { type: 'model', id: modelId },
          { type: 'reference', id: referenceId },
        ],
        steps: [{ id: 'synthesize', name: '合成' }],
        payload: { inferenceId: record.id },
      }).id
    } catch (error) {
      await store.remove(record.id)
      throw error
    }
    store.setTask(record.id, taskId)
    // 记下这次的选择，页面下次据此默认选中。
    ctx.gsvModel.setLastUsed(characterId, { modelId, referenceId })
    json(res, 202, store.get(record.id))
  })

  server.get('/api/gsv/inferences', async (req, res) => {
    const { page, size } = parsePagination(req.query)
    const raw = req.query.get('characterId')
    let characterId: number | undefined
    if (raw !== null && raw !== '') {
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
        throw AppError.badRequest('characterId 必须是正整数')
      }
      characterId = Number(raw)
    }
    json(res, 200, store.list({ page, size, characterId }))
  })

  server.get('/api/gsv/inferences/:id', async (req, res) => {
    const record = store.get(inferenceId(req))
    if (!record) throw notFound()
    json(res, 200, record)
  })

  server.get('/api/gsv/inferences/:id/audio', async (req, res) => {
    const id = inferenceId(req)
    const record = store.get(id)
    if (!record) throw notFound()
    const path = store.audioPath(id)
    if (record.status !== 'succeeded' || !path) {
      throw AppError.conflict('还没有合成出音频，等任务成功后再取', ErrorCodes.inferenceAudioNotReady, {
        status: record.status,
        taskId: record.taskId,
      })
    }
    let data: Buffer
    try {
      data = await readFile(path)
    } catch {
      throw AppError.notFound('合成出的音频文件已经不在了', ErrorCodes.inferenceAudioMissing)
    }
    res.status = 200
    res.headers.set('content-type', 'audio/wav')
    res.headers.set('cache-control', 'no-cache')
    res.bytes(data)
  })

  server.delete('/api/gsv/inferences/:id', async (req, res) => {
    const id = inferenceId(req)
    if (!store.get(id)) throw notFound()
    const users = ctx.task.usersOf({ type: 'inference', id })
    if (users.length) {
      throw AppError.conflict('推理还在排队或进行中，等它结束或取消后再删除', ErrorCodes.resourceInUse, {
        resource: { type: 'inference', id },
        tasks: users.map((task) => task.id),
      })
    }
    await store.remove(id)
    noContent(res)
  })
}
