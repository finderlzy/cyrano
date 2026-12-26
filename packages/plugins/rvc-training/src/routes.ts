// RVC 训练的接口：发起、列出、读取、删除训练记录。
// 发起时记下数据集版本和全部未剔除切片（不要求校对），把训练和登记两步排进任务队列。
import type { Context } from 'cordis'
import {
  ErrorCodes,
} from '@cyrano/shared'
import { AppError, json, noContent, readJsonObject } from '@cyrano/server-util'
import { parseParams } from './params'
import type { RvcTrainingStore } from './store'
import { rvcTrainingTask, type RvcTrainingPayload } from './task'

function notFound(): AppError {
  return AppError.notFound('RVC 训练记录不存在', ErrorCodes.rvcTrainingNotFound)
}

function trainingId(req: { params: unknown }): number {
  const raw = (req.params as { id: string }).id
  const id = /^\d+$/.test(raw) ? Number(raw) : 0
  if (!Number.isSafeInteger(id) || id < 1) throw notFound()
  return id
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw AppError.badRequest(`${name} 必须是正整数`)
  }
  return value
}

function filterId(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw AppError.badRequest(`${name} 必须是正整数`)
  }
  return Number(raw)
}

export function registerRoutes(ctx: Context, store: RvcTrainingStore): void {
  const server = ctx.server
  ctx.task.define(rvcTrainingTask(ctx, store))

  server.get('/api/rvc/trainings', async (req, res) => {
    json(res, 200, store.list(filterId(req.query, 'characterId')))
  })

  server.post('/api/rvc/trainings', async (req, res) => {
    const body = await readJsonObject(req)
    if (!ctx.compute.available('rvc')) {
      throw AppError.conflict('RVC 环境尚未就绪', ErrorCodes.environmentNotReady)
    }
    const characterId = positiveInt(body.characterId, 'characterId')
    if (typeof body.modelName !== 'string' || !body.modelName.trim()) {
      throw AppError.badRequest('modelName 不能为空')
    }
    if (!ctx.character.getCharacter(characterId)) {
      throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    }
    const dataset = ctx.dataset.getByCharacter(characterId)
    if (!dataset) throw AppError.notFound('数据集不存在', ErrorCodes.datasetNotFound)
    const activePreprocess = ctx.task.usersOf({ type: 'dataset', id: dataset.id })
      .filter((task) => task.type === 'preprocess')
    if (activePreprocess.length) {
      throw AppError.conflict('数据集正被清洗任务使用，等任务结束或取消后再训练', ErrorCodes.resourceInUse, {
        resource: { type: 'dataset', id: dataset.id },
        tasks: activePreprocess.map((task) => task.id),
      })
    }
    const snapshot = ctx.dataset.trainingSnapshot(characterId, { requireReviewed: false })
    const training = store.create({
      characterId,
      datasetId: snapshot.datasetId,
      datasetVersion: snapshot.version,
      sliceIds: snapshot.sliceIds,
      modelName: body.modelName.trim(),
      params: parseParams(body.params),
    })
    let taskId: number
    try {
      taskId = ctx.task.enqueue<RvcTrainingPayload>({
        type: 'rvc-training',
        target: { type: 'rvc-training', id: training.id },
        belongsTo: { type: 'character', id: characterId },
        uses: [
          { type: 'character', id: characterId },
          { type: 'dataset', id: snapshot.datasetId },
        ],
        steps: [
          { id: 'train', name: '训练 RVC 模型' },
          // 登记只是几秒的事，权重 0：训练那一步就能估出整个任务的剩余时间。
          { id: 'register', name: '登记模型', weight: 0 },
        ],
        payload: { trainingId: training.id },
      }).id
    } catch (error) {
      await store.remove(training.id)
      throw error
    }
    store.setTask(training.id, taskId)
    json(res, 202, store.get(training.id))
  })

  server.get('/api/rvc/trainings/:id', async (req, res) => {
    const training = store.get(trainingId(req))
    if (!training) throw notFound()
    json(res, 200, training)
  })

  server.delete('/api/rvc/trainings/:id', async (req, res) => {
    const id = trainingId(req)
    if (!store.get(id)) throw notFound()
    const users = ctx.task.usersOf({ type: 'rvc-training', id })
    if (users.length) {
      throw AppError.conflict('训练还在排队或进行中，等任务结束或取消后再删除', ErrorCodes.resourceInUse, {
        resource: { type: 'rvc-training', id },
        tasks: users.map((task) => task.id),
      })
    }
    await store.remove(id)
    noContent(res)
  })
}
