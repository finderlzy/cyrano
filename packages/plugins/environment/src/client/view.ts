// 环境页用到的文字。和界面分开，方便单独测试。
import type { EnvironmentAvailability, EnvironmentState, EnvironmentStepState } from '@cyrano/shared'

const stateLabels: Record<EnvironmentState, string> = {
  ready: '就绪',
  not_ready: '没就绪',
}

export function stateLabel(state: EnvironmentState): string {
  return stateLabels[state]
}

const stepLabels: Record<EnvironmentStepState, string> = {
  pending: '未完成',
  running: '检测中',
  done: '已完成',
  failed: '失败',
}

export function stepLabel(state: EnvironmentStepState): string {
  return stepLabels[state]
}

const connectionLabels: Record<EnvironmentStepState, string> = {
  pending: '未检测',
  running: '检测中',
  done: '已连接',
  failed: '连不上',
}

/** 计算端地址旁的连接状态。 */
export function connectionLabel(state: EnvironmentStepState): string {
  return connectionLabels[state]
}

/** 一份环境的就绪情况：就绪，或未就绪加原因。 */
export function availabilityText(environment: EnvironmentAvailability): string {
  if (environment.available) return '就绪'
  return environment.reason ? `未就绪：${environment.reason}` : '未就绪'
}

/** 文件大小的写法：按 MB 或 GB。 */
export function sizeText(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

/** 一个模型的状态：已下载，或缺几个文件、还差多少。 */
export function modelLabel(model: { files: Array<{ size: number; present: boolean }> }): string {
  const missing = model.files.filter((file) => !file.present)
  if (!missing.length) return '已下载'
  const size = sizeText(missing.reduce((sum, file) => sum + file.size, 0))
  return missing.length === model.files.length ? `未下载（${size}）` : `缺 ${missing.length} 个文件（${size}）`
}
