// 外壳服务：给插件两个入口，“请重新同步插件”和“跳到某个地址”。
// 插件管理开关插件后要用前者，任务浮层跳回角色或工程要用后者。
import { Service, type Context } from 'cordis'
import type { ShellService } from '@cyrano/client-util'

export class ShellServiceImpl extends Service implements ShellService {
  private readonly reload: () => Promise<void>

  constructor(ctx: Context, config: { reload: () => Promise<void> }) {
    super(ctx, 'shell')
    this.reload = config.reload
  }

  reloadPlugins(): Promise<void> {
    return this.reload()
  }

  // 外壳自己按地址切页，不引入路由库；改完地址发一个 popstate，让外壳和各页面按新地址重读。
  navigate(path: string, options: { replace?: boolean } = {}): void {
    if (options.replace) window.history.replaceState(null, '', path)
    else window.history.pushState(null, '', path)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }
}
