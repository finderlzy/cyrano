// 插件设置：只有批大小一项，写在配置文件里本插件的 settings.batchSize。
// 写得不对时不让插件起不来：提醒一声，按默认值继续。

export const defaultBatchSize = 4

/** 批大小上限。再大显存先吃紧，收益也不再明显。 */
export const maxBatchSize = 32

export function resolveBatchSize(
  settings: Record<string, unknown>,
  warn: (message: string) => void,
): number {
  const value = settings.batchSize
  if (value === undefined) return defaultBatchSize
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxBatchSize) return value
  warn(`GSV 推理优化的 batchSize 必须是 1 到 ${maxBatchSize} 的整数，当前为 ${JSON.stringify(value)}，按默认的 ${defaultBatchSize}`)
  return defaultBatchSize
}
