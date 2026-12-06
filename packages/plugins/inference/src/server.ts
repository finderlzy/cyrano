// 推理插件的后端：推理记录表、推理任务类型、推理参数扩展点（ctx.inference）、接口。
// 与已有插件接上的地方：
// 一、合成交给任务队列排队，真正的合成走 GSV 适配插件；
// 二、模型和参考音频从 GSV 模型插件取，发起后记下角色的“上次使用”；
// 三、参与角色的连带删除：删角色时删掉它的推理记录和音频；
// 四、按插件配置文件里的保留天数，定时删掉过期的推理记录和音频。
// 表结构升级走数据库插件的版本机制：第一版的表（按说话人）直接清掉，旧数据不迁移。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type { InferenceParamProvider, InferenceService, SchemaStep } from '@cyrano/shared'
import { ParamRegistry } from './params'
import { resolveRetentionDays, scheduleRetention, sweepExpired } from './retention'
import { registerRoutes } from './routes'
import { InferenceStore, inferenceSchema, type InferenceRow } from './store'
import { synthesisTask } from './synthesis'

export interface InferencePluginConfig {
  /** 用户数据目录；推理出的音频放在它下面的 inferences/。 */
  dataDir: string
  /** 插件配置文件里推理插件的设置，目前只有 retentionDays。 */
  settings?: Record<string, unknown>
}

class InferenceServiceImpl extends Service implements InferenceService {
  constructor(
    ctx: Context,
    private readonly registry: ParamRegistry,
  ) {
    super(ctx, 'inference')
  }

  // this.ctx 是调用方（调参插件）的上下文：登记归它，它关闭时自动撤销。
  registerParam(provider: InferenceParamProvider): void {
    const ctx = this.ctx
    const owner = () => ctx.get('pluginHost')?.pluginOf(ctx) ?? null
    ctx.effect(() => this.registry.add(provider, owner), `inference.param(${provider.name})`)
  }

  params() {
    return this.registry.list()
  }
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：第一版的推理记录是按说话人建的，旧数据不迁移，清掉重建。
  (editor) => {
    if (editor.hasColumn('inference_inferences', 'speaker_id')) editor.dropTable('inference_inferences')
  },
]

export const plugin = {
  name: 'inference',
  inject: ['server', 'database', 'task', 'gsv', 'character', 'gsvModel'],
  async apply(ctx: Context, config: InferencePluginConfig): Promise<void> {
    const registry = new ParamRegistry()
    ctx.database.migrate('inference', schemaSteps)
    const store = new InferenceStore({
      root: join(config.dataDir, 'inferences'),
      table: ctx.database.defineTable<InferenceRow>('inference_inferences', inferenceSchema),
      taskStatus: (taskId) => ctx.task.get(taskId)?.status,
    })
    // 本插件关着时删掉的角色，留下的记录和音频在这里清掉。
    await store.init(ctx.character.listCharacters().map((character) => character.id))

    ctx.character.registerDeletion({
      name: 'inference',
      stage: (characterId) => store.stageCharacter(characterId),
    })
    ctx.task.define(synthesisTask(ctx, store, registry))
    new InferenceServiceImpl(ctx, registry)

    // 启动时先清一次再对外提供接口，之后每小时清一次。
    const logger = ctx.logger('inference')
    const retention = {
      store,
      retentionDays: resolveRetentionDays(config.settings ?? {}, (message) => logger.warn(message)),
      inUse: (id: number) => ctx.task.usersOf({ type: 'inference', id }).length > 0,
      warn: (message: string, error?: unknown) => logger.warn(message, error),
    }
    await sweepExpired(retention)
    ctx.effect(() => scheduleRetention(retention), 'inference.retention')

    registerRoutes(ctx, { store, registry })
  },
}
