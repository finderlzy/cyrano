// 环境插件的前端入口：把“计算环境”块放进设置页；环境没就绪时，从首页把用户带到设置页。
import type { Context } from 'cordis'
import type { EnvironmentStatus } from '@cyrano/shared'
import { manifest } from '../manifest'
import { EnvironmentBlock } from './EnvironmentBlock'
import { ModelsBlock } from './ModelsBlock'

export { manifest }

// 只在用户一打开就停在首页时才带路（首页随后会退到导航第一项，所以要在装载时记下），不打断他后来打开的别的页面。
async function guideToSettings(ctx: Context, landedOnHome: boolean): Promise<void> {
  if (!landedOnHome) return
  try {
    const response = await fetch('/api/environment')
    if (!response.ok) return
    const status = (await response.json()) as EnvironmentStatus
    if (status.status === 'ready') return
    ctx.shell.navigate('/settings', { replace: true })
  } catch {
    // 读不到就算了，页面本身仍然可用。
  }
}

export const plugin = {
  name: 'environment',
  inject: ['settingsBlocks', 'shell'],
  apply(ctx: Context): void {
    ctx.settingsBlocks.add({ id: 'environment', order: 10, component: EnvironmentBlock })
    ctx.settingsBlocks.add({ id: 'models', order: 11, component: ModelsBlock })
    void guideToSettings(ctx, window.location.pathname === '/')
  },
}
