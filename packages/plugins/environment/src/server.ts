// 环境插件的后端：把计算容器和各环境的检测结果包成服务和接口，并登记全局门禁。
// 整体就绪只看计算容器是否连通；具体计算由计算端检查对应环境是否可用。
// “现在全部下载”是一个任务（models-download），和训练一样进队列、存数据库，重启后照样查得到。
import { Service, type Context } from 'cordis'
import {
  ErrorCodes,
  type ComputeAddressInfo,
  type ComputeStatus,
  type EnvironmentService,
  type EnvironmentStatus,
  type ErrorBody,
  type GateRequest,
  type ModelDownloadState,
  type ModelsOverview,
  type Task,
  type TaskService,
} from '@cyrano/shared'
import { AppError, json, readJsonObject } from '@cyrano/server-util'
import { EnvironmentChecker } from './checker'
import type { EnvironmentCheck } from './types'

export interface EnvironmentPluginConfig {
  /** 换一个检测函数；不给就问计算端。测试用它让环境随意就绪或没就绪。 */
  check?: EnvironmentCheck
}

// 问计算端：整体状态只反映计算容器是否连通，各环境单独报告。
export const askCompute: EnvironmentCheck = async (ctx) => {
  const compute = ctx.get('compute')
  if (!compute) return notReady('计算端插件没有开着')
  const status = await compute.refresh()
  if (!status.reachable) {
    const message =
      status.access === 'required' ? '计算容器需要口令' : status.access === 'denied' ? '计算容器的口令不对' : `连不上计算容器 ${status.url}`
    return notReady(message, { compute: status.url, reason: status.error })
  }
  return null
}

const notReady = (message: string, details: Record<string, unknown> = {}): ErrorBody => ({
  code: ErrorCodes.environmentNotReady,
  message,
  details,
})

// 环境状态由计算端提供；GSV 推理服务状态由 GSV 适配插件提供。
// 两者都是可选服务：对应插件关着时分别显示不可用、未启动。
function withCompute(ctx: Context, status: EnvironmentStatus): EnvironmentStatus {
  const compute = ctx.get('compute')
  const reported = compute?.status().environments
  const unavailable = { available: false, reason: '计算容器没有就绪' }
  const gsv = ctx.get('gsv')
  return {
    ...status,
    computeUrl: compute?.status().url ?? null,
    gpu: compute?.status().gpuStatus ?? null,
    environments: {
      cleaning: reported?.clean ?? unavailable,
      gsv: reported?.gsv ?? unavailable,
      rvc: reported?.rvc ?? unavailable,
    },
    gsv: gsv ? gsv.status() : { status: 'stopped', model: null },
  }
}

// 把检测结果挂成 ctx.environment，别的插件按名字用，不引用这个包的代码。
class EnvironmentServiceImpl extends Service implements EnvironmentService {
  constructor(
    ctx: Context,
    private readonly checker: EnvironmentChecker,
  ) {
    super(ctx, 'environment')
  }

  isReady() {
    return this.checker.isReady()
  }
  status() {
    return withCompute(this.ctx, this.checker.status())
  }
  async check() {
    return withCompute(this.ctx, await this.checker.check())
  }
  async ensureChecked() {
    return withCompute(this.ctx, await this.checker.ensureChecked())
  }
}

/** 全部下载的任务类型和参数：发起时缺的那些模型。 */
export const modelsDownloadType = 'models-download'
export interface ModelsDownloadPayload {
  refs: string[]
}
/** 下载任务挂在这个资源名下，用来找最近一个下载任务。 */
const downloadTarget = { type: 'environment', id: 1 }

/** 设置页显示的下载情况，由最近一个下载任务推出：排队和运行算 running，成功算 done，失败和取消算 failed。 */
export function downloadState(task: Task | undefined, lines: string[]): ModelDownloadState {
  if (!task) return { status: 'idle', progress: 0, lines: [], error: null }
  const step = task.steps[0]
  const tail = lines.slice(-30)
  if (task.status === 'queued' || task.status === 'running') {
    return { status: 'running', progress: step?.progress ?? 0, lines: tail, error: null, taskId: task.id }
  }
  if (task.status === 'succeeded') return { status: 'done', progress: 1, lines: tail, error: null, taskId: task.id }
  const error = task.status === 'cancelled' ? '下载已取消' : (task.error?.message ?? '下载失败')
  return { status: 'failed', progress: step?.progress ?? 0, lines: tail, error, taskId: task.id }
}

// 任务日志最后 30 行，去掉每行的时间前缀；读不到就当没有。
function logTail(task: TaskService, id: number): string[] {
  try {
    return task.log(id).slice(-30).map((line) => line.replace(/^\[[^\]]*\] /, ''))
  } catch {
    return []
  }
}

// 环境没就绪时，除了环境接口、插件接口和只读的查询接口，其余请求都不放行。
function isExempt(request: GateRequest): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return true
  return ['/api/environment', '/api/plugins'].some(
    (prefix) => request.path === prefix || request.path.startsWith(`${prefix}/`),
  )
}

export const plugin = {
  name: 'environment',
  inject: ['server', 'requestGate'],
  async apply(ctx: Context, config: EnvironmentPluginConfig = {}): Promise<void> {
    const probe = config.check ?? askCompute
    const checker = new EnvironmentChecker(() => probe(ctx))
    new EnvironmentServiceImpl(ctx, checker)

    // 启动时先检测一遍，第一个请求到来时门禁就是准的。
    await checker.ensureChecked()
    // 计算容器的情况一变（断开、重连、环境不可用）就重新检测，不用手动刷新。
    if (!config.check) ctx.on('compute/status', () => void checker.check().catch(() => undefined))

    ctx.requestGate.register((request): ErrorBody | null => {
      if (checker.isReady() || isExempt(request)) return null
      return {
        code: ErrorCodes.environmentNotReady,
        message: '计算容器没有就绪',
        details: { status: checker.status().status },
      }
    })

    ctx.server.get('/api/environment', async (_req, res) => {
      json(res, 200, withCompute(ctx, await checker.ensureChecked()))
    })

    // 模型按需下载：这里列出各模型有没有下好，也能一次全下。下载是一个任务，页面轮询进度。
    // 任务队列是可选的：在时登记任务类型，随它或本插件关闭撤销。
    ctx.inject(['task'], (inner) => {
      inner.task.define<ModelsDownloadPayload>({
        type: modelsDownloadType,
        async run({ payload, signal, progress, log }) {
          const compute = inner.get('compute')
          if (!compute) throw AppError.conflict('计算端插件没有开着', ErrorCodes.environmentNotReady)
          if (!payload.refs.length) {
            log('模型都已下好')
            return
          }
          await compute.ensureModels(payload.refs, { onLine: log, onProgress: progress, signal })
        },
      })
    })

    const overview = async (): Promise<ModelsOverview> => {
      const compute = ctx.get('compute')
      const models = compute ? await compute.models().catch(() => []) : []
      const task = ctx.get('task')
      const latest = task?.latestOf(downloadTarget)
      const lines = latest && task ? logTail(task, latest.id) : []
      return { models, download: downloadState(latest, lines) }
    }
    ctx.server.get('/api/environment/models', async (_req, res) => {
      json(res, 200, await overview())
    })
    // 同时只有一个进行中的下载任务，再点返回那一个。
    ctx.server.post('/api/environment/models/download', async (_req, res) => {
      const compute = ctx.get('compute')
      if (!compute) throw AppError.conflict('计算端插件没有开着', ErrorCodes.environmentNotReady)
      const task = ctx.get('task')
      if (!task) throw AppError.conflict('任务队列插件没有开着', ErrorCodes.environmentNotReady)
      if (!task.usersOf(downloadTarget).length) {
        const missing = (await compute.models())
          .filter((model) => model.files.some((file) => !file.present))
          .map((model) => model.ref)
        // 问计算端的这段时间里可能已经有人发起了，再看一次。
        if (!task.usersOf(downloadTarget).length) task.enqueue<ModelsDownloadPayload>({
          type: modelsDownloadType,
          target: downloadTarget,
          steps: [{ id: 'download', name: '下载模型', weight: 1 }],
          payload: { refs: missing },
        })
      }
      json(res, 202, await overview())
    })

    // 计算端地址：读现在的，或保存一个新的（可带 #口令，空串清掉）。保存后马上换用并连一次，连不上也保存。
    // 响应里没有口令，只说有没有。
    const addressInfo = (status: ComputeStatus): ComputeAddressInfo => {
      const compute = ctx.get('compute')!
      const outcome =
        status.reachable
          ? { result: 'ok' as const, message: '连上了' }
          : status.access === 'required'
            ? { result: 'required' as const, message: '连上了，但需要口令' }
            : status.access === 'denied'
              ? { result: 'denied' as const, message: '连上了，但口令不对' }
              : { result: 'unreachable' as const, message: '连不上这个地址' }
      return { ...compute.address(), ...outcome }
    }
    ctx.server.get('/api/environment/compute', async (_req, res) => {
      const compute = ctx.get('compute')
      if (!compute) throw AppError.conflict('计算端插件没有开着', ErrorCodes.environmentNotReady)
      json(res, 200, addressInfo(compute.status()))
    })
    ctx.server.put('/api/environment/compute', async (req, res) => {
      const compute = ctx.get('compute')
      if (!compute) throw AppError.conflict('计算端插件没有开着', ErrorCodes.environmentNotReady)
      const body = await readJsonObject(req)
      if (typeof body.address !== 'string') throw AppError.badRequest('address 必须是字符串')
      json(res, 200, addressInfo(await compute.setAddress(body.address)))
    })

    // 现在谁占着显卡、常驻服务和计算端工作区，只读，供排查。
    ctx.server.get('/api/environment/leases', async (_req, res) => {
      const compute = ctx.get('compute')
      if (!compute) throw AppError.conflict('计算端插件没有开着', ErrorCodes.environmentNotReady)
      json(res, 200, compute.resources.list())
    })

    ctx.server.post('/api/environment/check', async (_req, res) => {
      json(res, 200, withCompute(ctx, await checker.check()))
    })
  },
}
