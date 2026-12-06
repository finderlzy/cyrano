// 角色页上 RVC（变声）模型表的显示规则，与界面分开，方便单独测试。
import type { RvcModel } from '@cyrano/shared'
import { ApiError, type BlockReport } from '@cyrano/client-util'

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/** 模型表里名字下面的小字：RVC 版本、来源，带索引的写上。 */
export function rvcModelDetail(model: RvcModel): string {
  return [`v${model.version}`, model.source === 'trained' ? '训练' : '导入', model.hasIndex ? '带索引' : ''].filter(Boolean).join(' · ')
}

/** 模型这一步里 RVC 这一块：有模型就算完成，没有就是可以做的。训练中由训练插件另外报告。 */
export function rvcModelReport(modelCount: number): Pick<BlockReport, 'state'> {
  return modelCount > 0 ? { state: 'done' } : { state: 'active' }
}
