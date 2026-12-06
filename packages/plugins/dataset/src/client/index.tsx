// 数据集插件的前端入口：往角色页的“素材”“清洗校对”两步放块，往角色列表放“清洗出错/清洗中”的小状态。
// 只认角色页上位置的约定，不引用角色插件的代码；插件关掉，这些块随之撤下。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { CleanBlock } from './CleanBlock'
import { MaterialBlock } from './MaterialBlock'
import { CleanStatusPart } from './StatusPart'

export { manifest }

export const plugin = {
  name: 'dataset',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    ctx.characterSlots.add('material', { id: 'dataset-material', order: 10, component: MaterialBlock })
    ctx.characterSlots.add('clean', { id: 'dataset-clean', order: 10, component: CleanBlock })
    ctx.characterSlots.add('status', { id: 'dataset', order: 20, component: CleanStatusPart })
  },
}
