// GSV 模型与参考音频插件的后端：数据表、对外的服务、接口。
// 服务（ctx.gsvModel）是给推理、训练用的：登记参考音频和模型、更新上次选择、登记切片来源。
// 切片来源挂在调用方名下，调用方关闭时自动撤销。
// 参与角色的连带删除：删角色时删掉它在 GSV 下的模型、参考音频和记录；
// 单独删参考音频或模型时，走角色插件的同一套检查（被任务占用不能删）。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type {
  AddReferenceInput,
  GsvModelService,
  LastUsed,
  RegisterTrainedModelInput,
  SliceSource,
} from '@cyrano/shared'
import type { SchemaStep } from '@cyrano/shared'
import { defaultMediaTools, probeMediaDuration, type MediaTools } from '@cyrano/server-util/media'
import { probeDuration } from './audio'
import { registerRoutes } from './routes'
import {
  GsvModelStore,
  lastUsedSchema,
  modelSchema,
  referenceSchema,
  type LastUsedRow,
  type ModelRow,
  type ReferenceRow,
} from './store'

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：模型加“默认”标记；旧模型都不是默认。
  (editor) => {
    if (editor.tableExists('gsvmodel_models') && !editor.hasColumn('gsvmodel_models', 'is_default')) {
      editor.exec('ALTER TABLE gsvmodel_models ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0')
    }
  },
]

export interface GsvModelPluginConfig {
  /** 用户数据目录；GSV 的模型和参考音频放在它下面的 gsv/。 */
  dataDir: string
  /** 宿主一侧的 ffmpeg 和 ffprobe，默认用系统里的。 */
  media?: MediaTools
}

class GsvModelServiceImpl extends Service implements GsvModelService {
  constructor(
    ctx: Context,
    private readonly store: GsvModelStore,
    private readonly sliceSources: SliceSource[],
  ) {
    super(ctx, 'gsvModel')
  }

  getReference(id: number) {
    return this.store.findReference(id)
  }
  getModel(id: number) {
    return this.store.findModel(id)
  }
  listModels(characterId: number) {
    return this.store.listModels(characterId)
  }
  listReferences(characterId: number) {
    return this.store.listReferences(characterId)
  }
  addReference(characterId: number, input: AddReferenceInput) {
    return this.store.addReference(characterId, input)
  }
  registerTrainedModel(characterId: number, input: RegisterTrainedModelInput) {
    return this.store.registerTrainedModel(characterId, input)
  }
  setLastUsed(characterId: number, used: LastUsed) {
    this.store.setLastUsed(characterId, used)
  }

  // 登记挂在调用方名下：调用方（例如数据集插件）关闭时，这里自动撤销。
  registerSliceSource(source: SliceSource): void {
    this.ctx.effect(() => {
      this.sliceSources.push(source)
      return () => {
        const index = this.sliceSources.indexOf(source)
        if (index >= 0) this.sliceSources.splice(index, 1)
      }
    }, 'gsvModel.sliceSource')
  }
}

export const plugin = {
  name: 'gsv-model',
  inject: ['server', 'database', 'gsv', 'character'],
  async apply(ctx: Context, config: GsvModelPluginConfig): Promise<void> {
    const media = config.media ?? defaultMediaTools()
    const sliceSources: SliceSource[] = []
    ctx.database.migrate('gsv_model', schemaSteps)
    // 表名带插件名前缀：所有插件共用一个数据库文件，不加前缀容易撞名。
    const store = new GsvModelStore({
      root: join(config.dataDir, 'gsv'),
      references: ctx.database.defineTable<ReferenceRow>('gsvmodel_references', referenceSchema),
      models: ctx.database.defineTable<ModelRow>('gsvmodel_models', modelSchema),
      lastUsed: ctx.database.defineTable<LastUsedRow>('gsvmodel_last_used', lastUsedSchema),
      character: (id) => ctx.character.getCharacter(id),
      identifyWeights: (files) => ctx.gsv.identifyWeights(files),
      probeDuration: (file) => probeDuration(file, (path) => probeMediaDuration(path, media)),
      runDeletion: (target, own) => ctx.character.runDeletion(target, own),
    })
    await store.init()

    ctx.character.registerDeletion({
      name: 'gsv-model',
      stage: (characterId) => store.stageCharacter(characterId),
    })
    new GsvModelServiceImpl(ctx, store, sliceSources)
    registerRoutes(ctx, { store, sliceSource: () => sliceSources[0] })
  },
}
