// 角色插件的前端入口：登记角色页，提供角色页上的位置（素材、清洗校对、模型、参考音频四步和列表里的小状态），
// 并登记“任务属于哪个角色”，让任务浮层能显示角色名、跳回来。
import type { Context } from 'cordis'
import type { Character } from '@cyrano/shared'
import { CharacterSlotService, apiGet } from '@cyrano/client-util'
import { manifest } from '../manifest'
import { CharactersPage } from './CharactersPage'

export { manifest }

export const plugin = {
  name: 'character',
  inject: ['ui', 'shell'],
  apply(ctx: Context): void {
    new CharacterSlotService(ctx)
    ctx.ui.addPage({
      id: 'character',
      path: '/characters',
      title: '角色',
      nav: { label: '角色', order: 10 },
      component: () => <CharactersPage ctx={ctx} />,
    })
    ctx.ui.addTaskOwner({
      type: 'character',
      label: '角色',
      path: (id) => `/characters?id=${id}`,
      names: async () => new Map((await apiGet<Character[]>('/api/characters')).map((item) => [item.id, item.name])),
    })
  },
}
