// 前端插件加载器：让前端装着的插件和后端开着的保持一致。
// 以后端为准，前端不自己记开关状态。
import type { Context, Fiber, Plugin } from 'cordis'

interface ClientModule {
  plugin: Plugin
}

// 打包时找出所有插件的前端入口，但不立即加载，用到哪个才取哪个。
const modules = import.meta.glob<ClientModule>(
  '../../../packages/plugins/*/src/client/index.tsx',
)

function loaderFor(name: string): (() => Promise<ClientModule>) | undefined {
  return modules[`../../../packages/plugins/${name}/src/client/index.tsx`]
}

export class ClientPluginLoader {
  // 已装载的插件，卸载时靠它撤销。
  private readonly fibers = new Map<string, Fiber>()

  constructor(private readonly ctx: Context) {}

  // 同步一次：问后端要名单，多的卸掉，少的装上，已有的不动。
  // 启动时和每次开关后各调一次。
  async sync(): Promise<void> {
    const response = await fetch('/api/bootstrap', { cache: 'no-store' })
    if (!response.ok) {
      throw new Error(`无法读取插件列表（${response.status}）`)
    }
    const data = (await response.json()) as { plugins: string[] }
    const enabled = new Set(data.plugins)

    for (const [name, fiber] of [...this.fibers]) {
      if (enabled.has(name)) continue
      this.fibers.delete(name)
      await fiber.dispose()
    }

    for (const name of data.plugins) {
      if (this.fibers.has(name)) continue
      const load = loaderFor(name)
      if (!load) {
        console.warn(`插件 ${name} 没有客户端部分`)
        continue
      }
      const module = await load()
      const fiber = this.ctx.plugin(module.plugin)
      await fiber
      this.fibers.set(name, fiber)
    }
  }
}
