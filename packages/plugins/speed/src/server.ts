// 语速插件的后端：往推理插件的参数扩展点登记语速参数。登记随本插件关闭自动撤销。
import type { Context } from 'cordis'
import { speedParam } from './param'

export const plugin = {
  name: 'speed',
  inject: ['inference'],
  apply(ctx: Context): void {
    ctx.inference.registerParam(speedParam)
  },
}
