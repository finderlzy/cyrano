// RVC 模型插件的前端入口：往角色页“模型”里放 RVC 块，往角色列表放变声模型数。
// 插件关掉，这一块随之消失，模型这一步只剩 GSV；RVC 块上的训练和试变声由训练、推理插件放进它的位置。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { RvcBlock } from './RvcBlock'
import { ConversionStatusPart } from './StatusPart'

export { manifest }

export const plugin = {
  name: 'rvc-model',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    const slots = ctx.characterSlots
    ctx.characterSlots.add('model', { id: 'rvc-model', order: 20, component: (props) => <RvcBlock {...props} slots={slots} /> })
    ctx.characterSlots.add('status', { id: 'rvc-model', order: 15, component: ConversionStatusPart })
  },
}
