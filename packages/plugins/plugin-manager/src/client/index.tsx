// 插件管理的前端入口：把“插件”块放进设置页。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { PluginsBlock } from './PluginsBlock'

export { manifest }

export const plugin = {
  name: 'plugin-manager',
  inject: ['settingsBlocks', 'shell'],
  apply(ctx: Context): void {
    // 块里要靠上下文通知外壳重新加载插件，所以包一层把它传进去。
    ctx.settingsBlocks.add({ id: 'plugins', order: 20, component: () => <PluginsBlock ctx={ctx} /> })
  },
}
