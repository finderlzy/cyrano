// GSV 模型插件的前端入口：往角色页放“模型”里的 GSV 块、“参考音频”这一步，往角色列表放 TTS 模型数。
// 插件关掉，这些块随之撤下；GSV 块上的训练和试用由训练、推理插件放进它的位置。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { GsvBlock } from './GsvBlock'
import { ReferenceBlock } from './ReferenceBlock'
import { TtsStatusPart } from './StatusPart'

export { manifest }

export const plugin = {
  name: 'gsv-model',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    const slots = ctx.characterSlots
    ctx.characterSlots.add('model', { id: 'gsv-model', order: 10, component: (props) => <GsvBlock {...props} slots={slots} /> })
    ctx.characterSlots.add('reference', { id: 'gsv-reference', order: 10, component: ReferenceBlock })
    ctx.characterSlots.add('status', { id: 'gsv-model', order: 10, component: TtsStatusPart })
  },
}
