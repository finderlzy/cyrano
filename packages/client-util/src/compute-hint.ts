// 发起任务的按钮旁边的计算端提示：状态到文案、按钮能不能点的映射。
// 和界面分开，方便单独测试。完整的解决办法只在设置页显示，这里只用一句话说明，再指向设置页。
import type { EnvironmentStatus } from '@cyrano/shared'

/** 前端最多等显卡检查多久，毫秒。超过就放行，任务会在计算端排队等检查结果。 */
export const COMPUTE_CHECK_WAIT_MS = 15_000

export interface ComputeHint {
  /** 按钮要不要禁用。 */
  blocked: boolean
  /** 旁边要不要转圈。 */
  spinning: boolean
  /** 一行说明。 */
  text: string
  /** 要不要附“去设置页”的链接。 */
  settingsLink: boolean
}

/**
 * 计算端状态对应的提示；不需要提示（显卡可用，或还没读到状态）时返回 null。
 * checkingTooLong：显卡一直在检查，已经等过 COMPUTE_CHECK_WAIT_MS。
 */
export function computeHint(status: EnvironmentStatus | null, checkingTooLong = false): ComputeHint | null {
  if (!status) return null
  // 整体状态只反映能不能连上计算端；连不上时显卡状态也读不到。
  if (status.status === 'not_ready' || status.computeUrl === null) {
    return { blocked: true, spinning: false, text: '连不上计算端，去设置页检查地址', settingsLink: true }
  }
  const gpu = status.gpu
  if (!gpu || gpu.state === 'ready') return null
  switch (gpu.state) {
    case 'checking':
      return checkingTooLong
        ? { blocked: false, spinning: false, text: '计算端还在检查，可以先发起，会按检查结果执行', settingsLink: false }
        : { blocked: true, spinning: true, text: '正在检查计算端……', settingsLink: false }
    case 'none':
      return { blocked: false, spinning: false, text: '计算端没有显卡，会用 CPU 跑，很慢', settingsLink: false }
    case 'driver_missing':
      return { blocked: false, spinning: false, text: '没找到显卡驱动，会用 CPU 跑，很慢', settingsLink: true }
    case 'unusable':
      return { blocked: false, spinning: false, text: '显卡用不了，会用 CPU 跑，很慢', settingsLink: true }
  }
}
