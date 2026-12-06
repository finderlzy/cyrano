// 训练插件的前端入口：往角色页“模型”里 GSV 那一块的表头旁放“训练新模型”按钮，往模型表里放正在训练的行，
// 并向“模型”这一步和角色列表报告“训练中”。插件关掉，这些随之撤下。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { TrainingStatusPart, TrainingStepReport } from './Reports'
import { TrainButton } from './TrainDialog'
import { TrainingRows } from './TrainingRows'

export { manifest }

export const plugin = {
  name: 'training',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    ctx.characterSlots.add('model.gsv.actions', { id: 'training', order: 10, component: TrainButton })
    ctx.characterSlots.add('model.gsv.rows', { id: 'training', order: 10, component: TrainingRows })
    ctx.characterSlots.add('model', { id: 'gsv-training', order: 11, component: TrainingStepReport })
    ctx.characterSlots.add('status', { id: 'gsv-training', order: 30, component: TrainingStatusPart })
  },
}
