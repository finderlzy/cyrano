// 环境插件的后端：把计算容器和各环境的检测结果包成服务和接口，并登记全局门禁。
// 整体就绪只看计算容器是否连通；具体计算由计算端检查对应环境是否可用。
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

    // 模型按需下载：这里列出各模型有没有下好，也能一次全下。下载在后台做，页面轮询进度。
    let download: ModelDownloadState = { status: 'idle', progress: 0, lines: [], error: null }
    const overview = async (): Promise<ModelsOverview> => {
      const compute = ctx.get('compute')
      const models = compute ? await compute.models().catch(() => []) : []
      return { models, download }
    }
    ctx.server.get('/api/environment/models', async (_req, res) => {
      json(res, 200, await overview())
    })
    ctx.server.post('/api/environment/models/download', async (_req, res) => {
      const compute = ctx.get('compute')
      if (!compute) throw AppError.conflict('计算端插件没有开着', ErrorCodes.environmentNotReady)
      if (download.status !== 'running') {
        const refs = (await compute.models()).map((model) => model.ref)
        download = { status: 'running', progress: 0, lines: [], error: null }
        const state = download
        const keep = (line: string) => void (state.lines = [...state.lines, line].slice(-30))
        void compute.ensureModels(refs, { onLine: keep, onProgress: (fraction) => void (state.progress = fraction) }).then(
          () => {
            state.status = 'done'
            state.progress = 1
          },
          (error: unknown) => {
            state.status = 'failed'
            state.error = error instanceof Error ? error.message : String(error)
          },
        )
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

    ctx.server.post('/api/environment/check', async (_req, res) => {
      json(res, 200, withCompute(ctx, await checker.check()))
    })
  },
}
