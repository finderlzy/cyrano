// RVC 模型插件的后端：模型表、ctx.rvcModel 服务、接口，并在删角色时一并删它的 RVC 模型。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type { RvcModelService, SchemaStep } from '@cyrano/shared'
import { registerRoutes } from './routes'
import { RvcModelStore, rvcModelSchema, type RvcModelRow } from './store'

export interface RvcModelPluginConfig {
  dataDir: string
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：模型加训练数据的音高中位数；旧模型没有记，为空。
  (editor) => {
    if (editor.tableExists('rvc_models') && !editor.hasColumn('rvc_models', 'pitch_median')) {
      editor.exec('ALTER TABLE rvc_models ADD COLUMN pitch_median REAL')
    }
  },
  // 二：模型加“默认”标记；旧模型都不是默认。
  (editor) => {
    if (editor.tableExists('rvc_models') && !editor.hasColumn('rvc_models', 'is_default')) {
      editor.exec('ALTER TABLE rvc_models ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0')
    }
  },
]

class RvcModelServiceImpl extends Service implements RvcModelService {
  constructor(ctx: Context, private readonly store: RvcModelStore) {
    super(ctx, 'rvcModel')
  }

  getModel(id: number) {
    return this.store.getModel(id)
  }
  getTrainingModel(trainingId: number) {
    return this.store.getTrainingModel(trainingId)
  }
  listModels(characterId: number) {
    return this.store.listModels(characterId)
  }
  files(id: number) {
    return this.store.files(id)
  }
  registerModel(characterId: number, input: Parameters<RvcModelService['registerModel']>[1]) {
    return this.store.registerModel(characterId, input)
  }
  removeModel(id: number) {
    return this.store.removeModel(id)
  }
}

export const plugin = {
  name: 'rvc-model',
  inject: ['server', 'database', 'rvc', 'character', 'task'],
  async apply(ctx: Context, config: RvcModelPluginConfig): Promise<void> {
    ctx.database.migrate('rvc_model', schemaSteps)
    const store = new RvcModelStore(
      config.dataDir,
      ctx.database.defineTable<RvcModelRow>('rvc_models', rvcModelSchema),
      (id) => ctx.character.getCharacter(id),
    )
    await store.init()
    ctx.character.registerDeletion({
      name: 'rvc-model',
      stage: (characterId) => store.stageCharacter(characterId),
    })
    new RvcModelServiceImpl(ctx, store)
    registerRoutes(ctx, store)
  },
}
