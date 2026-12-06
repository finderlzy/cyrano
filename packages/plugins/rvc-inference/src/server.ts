// RVC 推理插件的后端：推理记录表、ctx.rvcInference 服务、接口；删角色时清掉它的推理记录和音频。
import { Service, type Context } from 'cordis'
import type { RvcInferenceService, SchemaStep } from '@cyrano/shared'
import { defaultMediaTools, type MediaTools } from '@cyrano/server-util/media'
import { registerRoutes } from './routes'
import { RvcInferenceStore, rvcInferenceSchema, type RvcInferenceRow } from './store'

export interface RvcInferencePluginConfig {
  dataDir: string
  media?: MediaTools
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：记录加变调相关的列；旧记录发起时没有变调，视为不变调。
  (editor) => {
    if (!editor.tableExists('rvc_inferences')) return
    const columns: Array<[string, string]> = [
      ['pitch_shift_auto', 'INTEGER NOT NULL DEFAULT 0'],
      ['pitch_shift', 'INTEGER'],
      ['suggested_pitch_shift', 'INTEGER'],
      ['input_pitch_median', 'REAL'],
      ['model_pitch_median', 'REAL'],
    ]
    for (const [name, type] of columns) {
      if (!editor.hasColumn('rvc_inferences', name)) editor.exec(`ALTER TABLE rvc_inferences ADD COLUMN ${name} ${type}`)
    }
  },
]

class RvcInferenceServiceImpl extends Service implements RvcInferenceService {
  constructor(ctx: Context, private readonly store: RvcInferenceStore) {
    super(ctx, 'rvcInference')
  }

  getInference(id: number) {
    return this.store.get(id)
  }
}

export const plugin = {
  name: 'rvc-inference',
  inject: ['server', 'database', 'task', 'compute', 'rvc', 'rvcModel', 'character'],
  async apply(ctx: Context, config: RvcInferencePluginConfig): Promise<void> {
    ctx.database.migrate('rvc_inference', schemaSteps)
    const store = new RvcInferenceStore(
      config.dataDir,
      ctx.database.defineTable<RvcInferenceRow>('rvc_inferences', rvcInferenceSchema),
      (id) => ctx.task.get(id)?.status,
      (id) => ctx.character.getCharacter(id) !== undefined,
    )
    await store.init()
    ctx.character.registerDeletion({
      name: 'rvc-inference',
      stage: (characterId) => store.stageCharacter(characterId),
    })
    new RvcInferenceServiceImpl(ctx, store)
    registerRoutes(ctx, store, config.media ?? defaultMediaTools())
  },
}
