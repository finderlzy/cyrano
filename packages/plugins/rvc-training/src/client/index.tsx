// RVC 训练插件的前端入口：往角色页“模型”里 RVC 那一块的表头旁放“训练新模型”按钮，往模型表里放正在训练的行，
// 并向“模型”这一步和角色列表报告“训练中”。插件关掉，这些随之撤下。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { RvcTrainingStatusPart, RvcTrainingStepReport } from './Reports'
import { RvcTrainButton } from './TrainDialog'
import { RvcTrainingRows } from './TrainingRows'

export { manifest }

export const plugin = {
  name: 'rvc-training',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    ctx.characterSlots.add('model.rvc.actions', { id: 'rvc-training', order: 10, component: RvcTrainButton })
    ctx.characterSlots.add('model.rvc.rows', { id: 'rvc-training', order: 10, component: RvcTrainingRows })
    ctx.characterSlots.add('model', { id: 'rvc-training', order: 21, component: RvcTrainingStepReport })
    ctx.characterSlots.add('status', { id: 'rvc-training', order: 31, component: RvcTrainingStatusPart })
  },
}
