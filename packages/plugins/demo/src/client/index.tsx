// 示例插件的前端入口：登记一个页面。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { DemoPage } from './DemoPage'

export { manifest }

export const plugin = {
  name: 'demo',
  inject: ['ui'],
  apply(ctx: Context): void {
    ctx.ui.addPage({
      id: 'demo',
      path: '/demo',
      title: '示例插件',
      component: DemoPage,
    })
  },
}
