// 插件管理的后端：把宿主的开关能力开放成三个接口。
// 逻辑全在宿主里，这里只做转接和入参校验。
import type { Context } from 'cordis'
import { ErrorCodes } from '@cyrano/shared'
import { AppError, json, readJsonObject } from '@cyrano/server-util'

export const plugin = {
  name: 'plugin-manager',
  inject: ['server', 'pluginHost'],
  apply(ctx: Context): void {
    // 列出全部插件及状态。
    ctx.server.get('/api/plugins', async (_req, res) => {
      json(res, 200, ctx.pluginHost.list())
    })

    // 关闭前先问一句：关掉它会连带关掉谁。前端据此弹确认框。
    ctx.server.get('/api/plugins/:name/dependents', async (req, res) => {
      const name = (req.params as { name: string }).name
      if (!ctx.pluginHost.list().some((item) => item.name === name)) {
        throw AppError.notFound(`插件 ${name} 不存在`, ErrorCodes.pluginNotFound)
      }
      json(res, 200, ctx.pluginHost.dependents(name))
    })

    // 开或关。连带关闭、依赖检查都由宿主处理。
    ctx.server.patch('/api/plugins/:name', async (req, res) => {
      const name = (req.params as { name: string }).name
      const body = await readJsonObject(req)
      if (typeof body.enabled !== 'boolean') {
        throw AppError.badRequest('enabled 必须是布尔值')
      }
      json(res, 200, await ctx.pluginHost.setEnabled(name, body.enabled))
    })
  },
}
