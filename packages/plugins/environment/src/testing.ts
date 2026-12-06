// 测试用的环境检测函数：别的插件的测试不关心环境本身，用它们让环境就绪或永远没就绪。
import { ErrorCodes } from '@cyrano/shared'
import type { EnvironmentCheck } from './types'

/** 永远就绪。 */
export function createReadyCheck(): EnvironmentCheck {
  return async () => null
}

/** 永远没就绪。 */
export function createNotReadyCheck(): EnvironmentCheck {
  return async () => ({ code: ErrorCodes.environmentNotReady, message: '计算容器没有就绪', details: {} })
}
