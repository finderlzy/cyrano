// 连带删除的编排：保证“要么全删、要么都不动”。
//
// 各插件的数据在各自的数据库连接和目录里，没法放进同一个事务，
// 所以用“先检查、再暂存、最后确认”：
// 暂存是真的删了，但留着撤回的办法（行记下来、文件挪进回收目录）；
// 中间任何一步失败就把已暂存的按相反顺序撤回，全部成功才确认。
import type { DeletionParticipant, DeletionTarget, StagedDeletion } from '@cyrano/shared'

export interface DeletionPlan {
  target: DeletionTarget
  participants: DeletionParticipant[]
  /** 删除发起方自己的那份数据：暂存删除，返回确认和撤回的办法。 */
  own: () => Promise<StagedDeletion>
  /** 撤回或确认时出的错只能记录，不能盖住真正的错误。 */
  log: (message: string, error: unknown) => void
}

export async function deleteWithParticipants(plan: DeletionPlan): Promise<void> {
  const { target, participants, own, log } = plan

  // 一、检查。这一步什么都没动，抛错就等于没发生。
  for (const participant of participants) await participant.check?.(target)

  // 二、暂存。只有删除整个角色才需要参与者删它们那份。
  const staged: Array<{ name: string; staged: StagedDeletion }> = []
  const rollbackAll = async () => {
    for (const item of staged.reverse()) {
      try {
        await item.staged.rollback()
      } catch (error) {
        log(`撤回 ${item.name} 的删除失败`, error)
      }
    }
  }
  try {
    if (target.kind === 'character') {
      for (const participant of participants) {
        if (!participant.stage) continue
        staged.push({ name: participant.name, staged: await participant.stage(target.characterId) })
      }
    }
    staged.push({ name: '发起方', staged: await own() })
  } catch (error) {
    await rollbackAll()
    throw error
  }

  // 三、确认。走到这里删除已经算数，确认时的错误只记录。
  for (const item of staged) {
    try {
      await item.staged.commit()
    } catch (error) {
      log(`确认 ${item.name} 的删除时出错`, error)
    }
  }
}
