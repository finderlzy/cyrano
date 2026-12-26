// 环境的共享约定：状态形状和服务接口。
// 环境在计算容器的镜像里，就绪与否由计算端报告；前端只读这里定义的类型。
import type { ComputeGpuStatus, ComputeModelStatus } from './compute'
import type { ErrorBody } from './error'

/** 环境整体状态。 */
export type EnvironmentState = 'ready' | 'not_ready'

/** 单个步骤的状态。 */
export type EnvironmentStepState = 'pending' | 'running' | 'done' | 'failed'

/** 环境检测的一步：计算容器连接状态。 */
export interface EnvironmentStep {
  id: string
  title: string
  status: EnvironmentStepState
  /** 失败的原因。 */
  error?: ErrorBody
}

export type EnvironmentName = 'cleaning' | 'gsv' | 'rvc'

export interface EnvironmentAvailability {
  available: boolean
  reason: string | null
}

/** GSV 推理服务状态，由 GSV 适配插件提供；它关着时为未启动。 */
export interface GsvStatus {
  status: 'stopped' | 'starting' | 'running'
  model: string | null
}

/** GET /api/environment 的响应。 */
export interface EnvironmentStatus {
  status: EnvironmentState
  /** 环境接口版本。 */
  version: string
  steps: EnvironmentStep[]
  /** 计算端的地址；计算端插件没开时为 null。 */
  computeUrl: string | null
  /** 三份环境分别由计算端报告，可用与否彼此独立。 */
  environments: Record<EnvironmentName, EnvironmentAvailability>
  /** 计算端的显卡状态；连不上计算端时为 null。 */
  gpu: ComputeGpuStatus | null
  gsv: GsvStatus
}

/** 全部下载的进度：下载在后台做，页面轮询它。 */
export interface ModelDownloadState {
  status: 'idle' | 'running' | 'done' | 'failed'
  /** 总进度，0 到 1。 */
  progress: number
  /** 最近的日志行。 */
  lines: string[]
  error: string | null
  /** 最近一个下载任务的编号；从没下载过时没有。 */
  taskId?: number
}

/** GET /api/environment/models 的响应：各按需下载的模型有没有下好，以及“全部下载”的进度。 */
export interface ModelsOverview {
  models: ComputeModelStatus[]
  download: ModelDownloadState
}

/** 环境插件提供的服务。 */
export interface EnvironmentService {
  /** 是否就绪。同步读最近一次检测结果。 */
  isReady(): boolean
  /** 最近一次检测结果，不重新检测。 */
  status(): EnvironmentStatus
  /** 重新检测一遍。 */
  check(): Promise<EnvironmentStatus>
  /** 至少检测过一次；没检测过就先检测。 */
  ensureChecked(): Promise<EnvironmentStatus>
}
