// 配音插件的前端入口：提供两个扩展位置，登记配音页，并登记“任务属于哪个工程”，让任务浮层能显示工程名、跳回来。
// 要用角色页的小状态（选角色时显示它能出哪些声），所以依赖角色插件的位置服务。
import type { Context } from 'cordis'
import type { DubbingProject } from '@cyrano/shared'
import { apiGet } from '@cyrano/client-util'
import { manifest } from '../manifest'
import { DubbingLineSourceService, DubbingVoiceSourceService } from './areas'
import { DubbingPage } from './DubbingPage'

export { manifest }

export const plugin = {
  name: 'dubbing',
  inject: ['ui', 'characterSlots'],
  apply(ctx: Context): void {
    const lineSources = new DubbingLineSourceService(ctx)
    const voiceSources = new DubbingVoiceSourceService(ctx)
    ctx.ui.addPage({
      id: 'dubbing',
      path: '/dubbings',
      title: '配音',
      // 配音排第一：打开软件默认进这里，导航顺序是配音、角色、设置。
      nav: { label: '配音', order: 5 },
      component: () => <DubbingPage lineSourceArea={lineSources} voiceSourceArea={voiceSources} characterSlots={ctx.characterSlots} />,
    })
    ctx.ui.addTaskOwner({
      type: 'dubbing',
      label: '配音工程',
      path: (id) => `/dubbings?id=${id}`,
      names: async () => new Map((await apiGet<DubbingProject[]>('/api/dubbings')).map((item) => [item.id, item.title])),
    })
  },
}
