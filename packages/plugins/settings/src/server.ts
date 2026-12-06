// 设置插件的后端：什么都不做。
// 设置页只在浏览器里拼装，各块的数据由放进来的那个插件自己的接口提供；
// 插件按“服务端必需、客户端可选”的规则仍要有这一部分。
import type { Context } from 'cordis'

export const plugin = {
  name: 'settings',
  inject: [],
  apply(_ctx: Context): void {},
}
