// 训练插件的后端：训练记录表、训练任务类型、接口。
// 与已有插件接上的地方：
// 一、训练交给任务队列排队，特征提取和训练走 GSV 适配插件；
// 二、训练清单从数据集插件取，删数据集时（事件）清掉对应的中间产物，记录留着；
// 三、成功后经 GSV 模型插件登记模型，带上模型版本、所基于的底模和数据集版本号；
// 四、参与角色的连带删除：删角色时删掉它的训练记录和中间产物。
// 表结构升级走数据库插件的版本机制：第一版的表（按说话人）直接清掉，旧数据不迁移。
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { SchemaStep } from '@cyrano/shared'
import { registerRoutes } from './routes'
import { TrainingStore, trainingSchema, type TrainingRow } from './store'
import { trainingTask } from './task'

export interface TrainingPluginConfig {
  /** 训练中间产物目录；每次训练的东西放在它下面的 trainings/<编号>/。 */
  workDir: string
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：第一版的训练记录是按说话人建的，没有数据集版本和切片记录，旧数据不迁移，清掉重建。
  (editor) => {
    if (editor.hasColumn('training_trainings', 'speaker_id')) editor.dropTable('training_trainings')
  },
]

export const plugin = {
  name: 'training',
  inject: ['server', 'database', 'task', 'gsv', 'character', 'gsvModel', 'dataset'],
  async apply(ctx: Context, config: TrainingPluginConfig): Promise<void> {
    ctx.database.migrate('training', schemaSteps)
    const store = new TrainingStore({
      root: join(config.workDir, 'trainings'),
      table: ctx.database.defineTable<TrainingRow>('training_trainings', trainingSchema),
      taskStatus: (taskId) => ctx.task.get(taskId)?.status,
    })
    // 本插件关着时删掉的角色和数据集，留下的记录和中间产物在这里清掉。
    await store.init({
      character: (id) => ctx.character.getCharacter(id) !== undefined,
      dataset: (id) => ctx.dataset.get(id) !== undefined,
    })

    ctx.character.registerDeletion({
      name: 'training',
      stage: async (characterId) => store.stageCharacter(characterId),
    })
    ctx.on('dataset/deleted', async (dataset) => {
      for (const id of store.idsOfDataset(dataset.id)) await store.clearWork(id)
    })

    ctx.task.define(trainingTask(ctx, store))
    registerRoutes(ctx, store)
  },
}
