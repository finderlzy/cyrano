// 角色页上 GSV 训练的显示规则，与界面分开，方便单独测试。
import { isTaskActive, type Dataset, type Training } from '@cyrano/shared'
import { ApiError, type BlockReport } from '@cyrano/client-util'

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/** 现在为什么不能训练；可以训练返回 null。要求没剔除的切片都校对过、且至少有一段。 */
export function trainingBlocker(dataset: Dataset | null): string | null {
  if (!dataset) return '没有数据集'
  if (dataset.status === 'preprocessing') return '正在清洗，清洗完再训练'
  if (dataset.keptSliceCount === 0) return '清洗校对完成后可训练'
  if (dataset.unreviewedCount > 0) return `还有 ${dataset.unreviewedCount} 条切片没校对`
  return null
}

const running = (trainings: Training[]) => trainings.filter((item) => isTaskActive(item.status))

/** 训练在“模型”这一步里的报告：有训练在跑就是进行中；没有就没什么要说的。 */
export function trainingBlockReport(trainings: Training[]): BlockReport | null {
  const count = running(trainings).length
  return count ? { state: 'active', busy: true, summary: `训练中 ${count} 个` } : null
}

/** 角色列表里的小状态。 */
export function trainingStatusPart(trainings: Training[]): string | null {
  return running(trainings).length ? '训练中' : null
}
