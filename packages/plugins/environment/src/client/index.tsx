// 环境插件的前端入口：把“计算环境”块放进设置页；环境没就绪时，在顶栏放一个去设置页的提示。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { EnvironmentBlock } from './EnvironmentBlock'
import { ModelsBlock } from './ModelsBlock'
import { EnvironmentHint } from './EnvironmentHint'

export { manifest }

export const plugin = {
  name: 'environment',
  inject: ['settingsBlocks', 'shell', 'ui'],
  apply(ctx: Context): void {
    ctx.settingsBlocks.add({ id: 'environment', order: 10, component: EnvironmentBlock })
    ctx.settingsBlocks.add({ id: 'models', order: 11, component: ModelsBlock })
    ctx.ui.addTopbarItem({ id: 'environment-hint', order: 5, component: () => <EnvironmentHint ctx={ctx} /> })
  },
}
