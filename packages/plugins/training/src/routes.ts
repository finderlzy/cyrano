// 训练接口，对应 docs/api.md 第 7 节。这里只管请求的解析和校验、响应的形状。
import type { Context } from 'cordis'
import {
  ErrorCodes,
  modelVersions,
  trainingParamSpecs,
  type ModelVersion,
  type TrainingParams,
} from '@cyrano/shared'
import { AppError, json, noContent, readJsonObject } from '@cyrano/server-util'
import type { TrainingStore } from './store'
import { trainingSteps, type TrainingPayload } from './task'

type Fields = Record<string, unknown>

function trainingId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw notFound()
  return id
}

function notFound(): AppError {
  return AppError.notFound('训练记录不存在', ErrorCodes.trainingNotFound)
}

function optionalFilter(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw AppError.badRequest(`${name} 必须是正整数`)
  return Number(raw)
}

// 参数：类型不对 400；不认识或超出范围 422。
function parseParams(raw: unknown): TrainingParams {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw AppError.badRequest('params 必须是对象')
  }
  const given = (raw ?? {}) as Fields
  const params = {} as TrainingParams
  for (const key of Object.keys(given)) {
    if (!(key in trainingParamSpecs)) {
      throw new AppError(422, ErrorCodes.unknownParameter, `没有这个训练参数：${key}`, {
        name: key,
        known: Object.keys(trainingParamSpecs),
      })
    }
  }
  for (const [key, spec] of Object.entries(trainingParamSpecs) as Array<[keyof TrainingParams, (typeof trainingParamSpecs)[keyof TrainingParams]]>) {
    const value = given[key]
    if (value === undefined || value === null) {
      params[key] = spec.default
      continue
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) throw AppError.badRequest(`${key} 必须是数字`)
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      throw new AppError(422, ErrorCodes.invalidParameter, `${spec.title}要是 ${spec.min} 到 ${spec.max} 之间的整数`, {
        name: key,
        value,
        min: spec.min,
        max: spec.max,
      })
    }
    params[key] = value
  }
  return params
}

export function registerRoutes(ctx: Context, store: TrainingStore): void {
  const server = ctx.server

  server.get('/api/gsv/trainings', async (req, res) => {
    json(
      res,
      200,
      store.list({ characterId: optionalFilter(req.query, 'characterId'), datasetId: optionalFilter(req.query, 'datasetId') }),
    )
  })

  server.post('/api/gsv/trainings', async (req, res) => {
    const body = await readJsonObject(req)
    const characterId = body.characterId
    if (typeof characterId !== 'number' || !Number.isSafeInteger(characterId) || characterId < 1) {
      throw AppError.badRequest('characterId 必须是正整数')
    }
    if (typeof body.baseModel !== 'string' || !body.baseModel) throw AppError.badRequest('baseModel 不能为空')
    if (typeof body.modelName !== 'string' || !body.modelName.trim()) throw AppError.badRequest('modelName 不能为空')
    const params = parseParams(body.params)
    if (!(modelVersions as readonly string[]).includes(body.baseModel)) {
      throw new AppError(422, ErrorCodes.unsupportedModelVersion, `首版只支持 ${modelVersions.join('、')} 两种底模`, {
        version: body.baseModel,
        supported: [...modelVersions],
      })
    }
    if (!ctx.character.getCharacter(characterId)) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    const dataset = ctx.dataset.getByCharacter(characterId)
    if (!dataset) throw AppError.notFound('数据集不存在', ErrorCodes.datasetNotFound)
    // 正在清洗时切片还在变，不能训练；别的训练排着不碍事（训练不改数据集）。
    // 清洗和重新识别都会改切片，等它们结束再训练；别的训练排着不碍事。
    const busy = ctx.task.usersOf({ type: 'dataset', id: dataset.id }).filter((task) => task.type === 'preprocess' || task.type === 're-recognize')
    if (busy.length) {
      throw AppError.conflict('数据集正被任务使用，等任务结束或取消后再训练', ErrorCodes.resourceInUse, {
        resource: { type: 'dataset', id: dataset.id },
        tasks: busy.map((task) => task.id),
      })
    }
    // 没剔除的切片都校对过才能训练；此刻的版本号和切片就是这次训练的依据，记进训练记录。
    const snapshot = ctx.dataset.trainingSnapshot(characterId)

    const training = store.create({
      characterId,
      datasetId: snapshot.datasetId,
      datasetVersion: snapshot.version,
      sliceIds: snapshot.sliceIds,
      baseModel: body.baseModel as ModelVersion,
      modelName: body.modelName.trim(),
      params,
    })
    let taskId: number
    try {
      taskId = ctx.task.enqueue<TrainingPayload>({
        type: 'training',
        target: { type: 'training', id: training.id },
        belongsTo: { type: 'character', id: characterId },
        // 训练结束前，角色不能删，数据集不能删也不能改。
        uses: [
          { type: 'character', id: characterId },
          { type: 'dataset', id: snapshot.datasetId },
        ],
        steps: trainingSteps,
        payload: { trainingId: training.id },
      }).id
    } catch (error) {
      await store.remove(training.id)
      throw error
    }
    store.setTask(training.id, taskId)
    json(res, 202, store.get(training.id))
  })

  server.get('/api/gsv/trainings/:id', async (req, res) => {
    const training = store.get(trainingId(req))
    if (!training) throw notFound()
    json(res, 200, training)
  })

  server.delete('/api/gsv/trainings/:id', async (req, res) => {
    const id = trainingId(req)
    if (!store.get(id)) throw notFound()
    const users = ctx.task.usersOf({ type: 'training', id })
    if (users.length) {
      throw AppError.conflict('训练还在排队或进行中，等它结束或取消后再删除', ErrorCodes.resourceInUse, {
        resource: { type: 'training', id },
        tasks: users.map((task) => task.id),
      })
    }
    await store.remove(id)
    noContent(res)
  })
}
