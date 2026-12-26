// 数据集插件的后端：数据表、清洗任务类型、清洗步骤扩展点（ctx.dataset）、接口。
// 与已有插件接上的地方：
// 一、清洗交给任务队列排队，素材在宿主转成 WAV，各步骤经计算端在清洗环境里跑；
// 二、给 GSV 模型插件登记切片来源，“从已校对的切片登记参考音频”由它取音频和文本，GSV 模型插件不依赖本插件；
// 三、每个角色始终一份数据集：监听“角色建好了”给它建一份，启动时给没有数据集的角色补建；
//     参与角色的连带删除：删角色时删掉它的数据集（不再重建）；
// 四、给训练插件提供训练快照和训练清单，删数据集时发出事件，训练插件据此清掉中间产物。
// 表结构升级走数据库插件的版本机制：第一版的表（按说话人）直接清掉，旧数据不迁移。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import {
  ErrorCodes,
  type DatasetService,
  type DatasetTrainingSnapshot,
  type GsvTrainingEntry,
  type PreprocessStepProvider,
  type SchemaStep,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { defaultMediaTools, type MediaTools } from '@cyrano/server-util/media'
import { preprocessTask } from './pipeline'
import { reRecognizeTask } from './recognize'
import { registerRoutes } from './routes'
import { StepRegistry } from './steps'
import {
  DatasetStore,
  datasetSchema,
  materialSchema,
  sliceSchema,
  type DatasetRow,
  type MaterialRow,
  type SliceRow,
} from './store'

export interface DatasetPluginConfig {
  /** 用户数据目录；素材和切片放在它下面的 datasets/。 */
  dataDir: string
  /** 训练中间产物目录；清洗各步的产出放在它下面的 datasets/。 */
  workDir: string
  /** 宿主一侧的 ffmpeg 和 ffprobe，默认用系统里的。 */
  media?: MediaTools
}

class DatasetServiceImpl extends Service implements DatasetService {
  constructor(
    ctx: Context,
    private readonly store: DatasetStore,
    private readonly registry: StepRegistry,
  ) {
    super(ctx, 'dataset')
  }

  // this.ctx 是调用方（清洗步骤插件）的上下文：登记归它，它关闭时自动撤销。
  registerStep(provider: PreprocessStepProvider): void {
    const ctx = this.ctx
    const owner = () => ctx.get('pluginHost')?.pluginOf(ctx) ?? null
    ctx.effect(() => this.registry.add(provider, owner), `dataset.step(${provider.id})`)
  }

  steps() {
    return this.registry.list()
  }

  get(id: number) {
    return this.store.get(id)
  }

  getByCharacter(characterId: number) {
    return this.store.getByCharacter(characterId)
  }

  trainingSnapshot(characterId: number, options?: { requireReviewed?: boolean }): DatasetTrainingSnapshot {
    return this.store.trainingSnapshot(characterId, options)
  }

  trainingEntries(datasetId: number, sliceIds: number[]): GsvTrainingEntry[] {
    const dataset = this.store.require(datasetId)
    return this.store.trainingEntries(datasetId, sliceIds, dataset.language)
  }
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：第一版的表是按说话人建的（一个说话人可有多份数据集，没有版本号），结构对不上，旧数据不迁移，整套清掉重建。
  (editor) => {
    if (!editor.hasColumn('dataset_datasets', 'speaker_id')) return
    editor.dropTable('dataset_slices')
    editor.dropTable('dataset_materials')
    editor.dropTable('dataset_datasets')
  },
  // 二：素材加“导入的已清洗音频”标记。
  (editor) => {
    if (!editor.tableExists('dataset_materials')) return
    if (!editor.hasColumn('dataset_materials', 'imported')) {
      editor.exec('ALTER TABLE dataset_materials ADD COLUMN imported INTEGER NOT NULL DEFAULT 0')
    }
  },
  // 三：数据集加“用户声明素材已经切好”标记：之后发起清洗跳过切片。
  (editor) => {
    if (!editor.tableExists('dataset_datasets')) return
    if (!editor.hasColumn('dataset_datasets', 'presliced')) {
      editor.exec('ALTER TABLE dataset_datasets ADD COLUMN presliced INTEGER NOT NULL DEFAULT 0')
    }
  },
]

export const plugin = {
  name: 'dataset',
  inject: ['server', 'database', 'task', 'character'],
  async apply(ctx: Context, config: DatasetPluginConfig): Promise<void> {
    const registry = new StepRegistry()
    ctx.database.migrate('dataset', schemaSteps)
    // 表名带插件名前缀；素材和切片引用数据集，要先建数据集的表。
    const datasets = ctx.database.defineTable<DatasetRow>('dataset_datasets', datasetSchema)
    const store = new DatasetStore({
      root: join(config.dataDir, 'datasets'),
      workRoot: join(config.workDir, 'datasets'),
      datasets,
      materials: ctx.database.defineTable<MaterialRow>('dataset_materials', materialSchema),
      slices: ctx.database.defineTable<SliceRow>('dataset_slices', sliceSchema),
      taskStatus: (taskId) => ctx.task.get(taskId)?.status,
      characterLanguage: (characterId) => ctx.character.getCharacter(characterId)?.language,
    })
    // 本插件关着时删掉的角色，留下的数据集在这里清掉；本插件关着时建的角色，在这里补建数据集。
    await store.init(ctx.character.listCharacters().map((character) => character.id))
    ctx.on('character/created', (character) => {
      store.ensureFor(character.id)
    })
    const media = config.media ?? defaultMediaTools()

    ctx.character.registerDeletion({
      name: 'dataset',
      async stage(characterId) {
        const staged = await store.stageCharacter(characterId)
        return {
          rollback: staged.rollback,
          async commit() {
            await staged.commit()
            for (const dataset of staged.datasets) await ctx.parallel('dataset/deleted', dataset)
          },
        }
      },
    })

    // 只认已校对、没剔除的切片；音频交给 GSV 模型插件复制一份。
    // GSV 模型插件没开时没有这个服务，登记随它出现再补上。
    ctx.inject(['gsvModel'], (inner) => {
      inner.gsvModel.registerSliceSource({
        async resolve(sliceId, characterId) {
          const slice = store.findSlice(sliceId)
          if (!slice) return null
          const dataset = store.require(slice.datasetId)
          if (dataset.characterId !== characterId) {
            throw new AppError(422, ErrorCodes.notOwnedByCharacter, `切片 ${sliceId} 不属于角色 ${characterId}`, {
              sliceId,
              characterId,
            })
          }
          if (!slice.reviewed) {
            throw AppError.conflict('这段切片还没有校对', ErrorCodes.sliceNotReviewed, { sliceId })
          }
          if (slice.excluded) throw new AppError(422, ErrorCodes.sliceExcluded, '这段切片已经剔除，不能作为参考音频', { sliceId })
          return { file: slice.path, text: slice.text, language: dataset.language }
        },
      })
    })

    ctx.task.define(preprocessTask({ store, registry, media }))
    ctx.task.define(reRecognizeTask({ store, registry }))
    new DatasetServiceImpl(ctx, store, registry)
    registerRoutes(ctx, { store, registry, media })
  },
}
