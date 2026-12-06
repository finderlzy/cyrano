// RVC 训练插件的后端：训练记录表、ctx.rvcTraining 服务、接口；删角色或数据集时清掉相关记录和中间产物。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type { RvcTrainingService } from '@cyrano/shared'
import { registerRoutes } from './routes'
import { RvcTrainingStore, rvcTrainingSchema, type RvcTrainingRow } from './store'

export interface RvcTrainingPluginConfig {
  workDir: string
}

class RvcTrainingServiceImpl extends Service implements RvcTrainingService {
  constructor(ctx: Context, private readonly store: RvcTrainingStore) {
    super(ctx, 'rvcTraining')
  }

  getTraining(id: number) {
    return this.store.get(id)
  }
  listTrainings(characterId?: number) {
    return this.store.list(characterId)
  }
}

export const plugin = {
  name: 'rvc-training',
  inject: ['server', 'database', 'task', 'compute', 'rvc', 'rvcModel', 'character', 'dataset'],
  async apply(ctx: Context, config: RvcTrainingPluginConfig): Promise<void> {
    const store = new RvcTrainingStore(
      join(config.workDir, 'rvc-trainings'),
      ctx.database.defineTable<RvcTrainingRow>('rvc_trainings', rvcTrainingSchema),
      (id) => ctx.task.get(id)?.status,
      (id) => ctx.character.getCharacter(id) !== undefined,
    )
    await store.init()
    ctx.character.registerDeletion({
      name: 'rvc-training',
      stage: (characterId) => store.stageCharacter(characterId),
    })
    ctx.on('dataset/deleted', async (dataset) => {
      for (const id of store.idsOfDataset(dataset.id)) await store.clearWork(id)
    })
    new RvcTrainingServiceImpl(ctx, store)
    registerRoutes(ctx, store)
  },
}
