// RVC 推理插件的前端入口：往角色页“模型”里 RVC 那一块放试变声区。插件关掉，试变声区随之消失。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { RvcTrial } from './Trial'

export { manifest }

export const plugin = {
  name: 'rvc-inference',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    ctx.characterSlots.add('model.rvc.trial', { id: 'rvc-inference', order: 10, component: RvcTrial })
  },
}
