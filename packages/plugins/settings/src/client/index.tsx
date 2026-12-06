// 设置插件的前端入口：登记导航里的“设置”和设置页，并提供页上放块的位置。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { SettingsBlockService } from './blocks'
import { SettingsPage } from './SettingsPage'

export { manifest }

export const plugin = {
  name: 'settings',
  inject: ['ui'],
  apply(ctx: Context): void {
    const blocks = new SettingsBlockService(ctx)
    ctx.ui.addPage({
      id: 'settings',
      path: '/settings',
      title: '设置',
      nav: { label: '设置', order: 30 },
      component: () => <SettingsPage blocks={blocks} />,
    })
  },
}
