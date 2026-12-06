// 角色插件对外的数据形状和服务。
// 数据集、各引擎只依赖这里的接口，不引用角色插件的代码。

/** 语言：zh 中文、ja 日语。 */
export type Language = 'zh' | 'ja'
export const languages: readonly Language[] = ['zh', 'ja']

/** 角色：声音的主人，只有名字、语言、备注；模型和参考音频归各引擎。 */
export interface Character {
  id: number
  name: string
  language: Language
  note: string
  createdAt: string
}

/** 被删除的东西。 */
export interface DeletionTarget {
  kind: 'character' | 'reference' | 'model'
  id: number
  characterId: number
}

/** 一次已执行但还可撤回的删除。 */
export interface StagedDeletion {
  /** 确认删除，之后无法撤回；这一步出错只记录，不影响结果。 */
  commit(): void | Promise<void>
  /** 撤回，让数据回到删除之前的样子。 */
  rollback(): void | Promise<void>
}

/**
 * 参与连带删除的插件（数据集、各引擎、任务队列等）。
 * 删除角色分三步：
 * 一、所有参与者先检查，任何一个抛错（例如被任务占用，409）就整体不动；
 * 二、依次暂存删除，其中一个失败，前面已暂存的全部撤回；
 * 三、角色自己的数据删完后，统一确认。
 * 删除参考音频或模型（由 GSV 引擎发起）时只执行检查。
 */
export interface DeletionParticipant {
  name: string
  check?(target: DeletionTarget): void | Promise<void>
  stage?(characterId: number): Promise<StagedDeletion>
}

export interface CharacterService {
  listCharacters(): Character[]
  getCharacter(id: number): Character | undefined
  /** 登记连带删除的参与者。插件关闭时自动撤销。 */
  registerDeletion(participant: DeletionParticipant): void
  /**
   * 按角色的连带删除流程执行一次删除：先让所有参与者检查，再暂存、确认。
   * 供引擎插件删除自己的参考音频和模型时复用同一套检查（例如被任务占用不能删）。
   * own 暂存引擎自己那部分，返回确认和撤回的办法。
   */
  runDeletion(target: DeletionTarget, own: () => Promise<StagedDeletion>): Promise<void>
}

declare module 'cordis' {
  interface Context {
    character: CharacterService
  }
  interface Events {
    /** 角色建好了（角色插件用 parallel 发出，等各监听方做完）。数据集插件据此给它建一份数据集。 */
    'character/created'(character: Character): void | Promise<void>
  }
}
