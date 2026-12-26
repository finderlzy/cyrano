// 配音插件的后端：工程和台词的存储、两个扩展点、合成与导出任务、接口。
// 这里只认识“台词来源”和“声音来源”两种登记，不认识 srt，也不认识 GSV。
// 表结构走数据库插件的版本机制；表名带 dubbing_ 前缀。
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type {
  DubbingService,
  SchemaStep,
  LineSourceProvider,
  LineSourceInfo,
  VoiceSourceInfo,
  VoiceSourceProvider,
} from '@cyrano/shared'
import { defaultMediaTools, type MediaTools } from '@cyrano/server-util/media'
import { exportTask } from './export'
import { recognizeTask } from './recognition'
import { LineSourceRegistry, VoiceSourceRegistry } from './registry'
import { registerRoutes } from './routes'
import {
  DubbingStore,
  dubbingSchema,
  exportSchema,
  lineSchema,
  versionSchema,
  type DubbingRow,
  type ExportRow,
  type LineRow,
  type VersionRow,
} from './store'
import { synthesizingLines, type SynthesisNotes } from './state'
import { synthesisTask, type SynthesisPayload } from './synthesis'

export interface DubbingPluginConfig {
  /** 用户数据目录；视频、台词音频和导出结果放在它下面的 dubbings/。 */
  dataDir: string
  /** 宿主一侧的 ffmpeg 和 ffprobe，默认用系统里的。 */
  media?: MediaTools
}

// 表结构升级，只能往后加。
const schemaSteps: SchemaStep[] = [
  // 一：变声配音。工程加变声设置和变好的整条音轨，台词的合成快照加“是不是整条音轨变声”。旧工程都是字幕配音，取默认值。
  (editor) => {
    const add = (table: string, column: string, type: string) => {
      if (editor.tableExists(table) && !editor.hasColumn(table, column)) {
        editor.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
      }
    }
    add('dubbing_dubbings', 'conversion_model_id', 'INTEGER')
    add('dubbing_dubbings', 'pitch_shift', 'INTEGER')
    add('dubbing_dubbings', 'conversion_rev', 'INTEGER NOT NULL DEFAULT 0')
    add('dubbing_dubbings', 'converted_path', 'TEXT')
    add('dubbing_dubbings', 'converted_rev', 'INTEGER')
    add('dubbing_dubbings', 'conv_pitch_shift', 'INTEGER')
    add('dubbing_dubbings', 'conv_suggested', 'INTEGER')
    add('dubbing_dubbings', 'conv_input_median', 'REAL')
    add('dubbing_dubbings', 'conv_model_median', 'REAL')
    add('dubbing_lines', 'synth_track', 'INTEGER NOT NULL DEFAULT 0')
  },
  // 二：按材料开始配音和生成历史。工程加材料、台词语言、默认出声方式；台词加选中的版本和“等着合成”标记。
  // 旧工程都是视频：字幕配音当作“视频加字幕”，变声配音当作“视频里有自己的台词”。生成历史的表由 defineTable 建。
  (editor) => {
    const add = (table: string, column: string, type: string) => {
      if (editor.tableExists(table) && !editor.hasColumn(table, column)) {
        editor.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
      }
    }
    // 只有升级旧库时（表在、列还没有）才要把旧的变声配音工程改成新的材料名。
    const legacy = editor.tableExists('dubbing_dubbings') && !editor.hasColumn('dubbing_dubbings', 'material')
    add('dubbing_dubbings', 'material', "TEXT NOT NULL DEFAULT 'video-subtitle'")
    add('dubbing_dubbings', 'language', "TEXT NOT NULL DEFAULT 'zh'")
    add('dubbing_dubbings', 'default_voice', 'TEXT')
    if (legacy) editor.exec("UPDATE dubbing_dubbings SET material = 'video-voice' WHERE kind = 'voice'")
    add('dubbing_lines', 'version_id', 'INTEGER')
    add('dubbing_lines', 'busy', 'INTEGER NOT NULL DEFAULT 0')
  },
  // 三：工程的 TTS 语速。
  (editor) => {
    if (editor.tableExists('dubbing_dubbings') && !editor.hasColumn('dubbing_dubbings', 'speed')) {
      editor.exec('ALTER TABLE dubbing_dubbings ADD COLUMN speed REAL')
    }
  },
]

class DubbingServiceImpl extends Service implements DubbingService {
  constructor(
    ctx: Context,
    private readonly lineRegistry: LineSourceRegistry,
    private readonly voiceRegistry: VoiceSourceRegistry,
  ) {
    super(ctx, 'dubbing')
  }

  // this.ctx 是调用方插件的上下文：登记归它，它关闭时自动撤销。
  registerLineSource(provider: LineSourceProvider): void {
    const ctx = this.ctx
    const owner = () => ctx.get('pluginHost')?.pluginOf(ctx) ?? null
    ctx.effect(() => this.lineRegistry.add(provider, owner), `dubbing.lineSource(${provider.id})`)
  }

  registerVoiceSource(provider: VoiceSourceProvider): void {
    const ctx = this.ctx
    const owner = () => ctx.get('pluginHost')?.pluginOf(ctx) ?? null
    ctx.effect(() => this.voiceRegistry.add(provider, owner), `dubbing.voiceSource(${provider.id})`)
  }

  lineSources(): LineSourceInfo[] {
    return this.lineRegistry.list()
  }

  voiceSources(): VoiceSourceInfo[] {
    return this.voiceRegistry.list()
  }
}

export const plugin = {
  name: 'dubbing',
  inject: ['server', 'database', 'task', 'character', 'requestGate'],
  async apply(ctx: Context, config: DubbingPluginConfig): Promise<void> {
    ctx.database.migrate('dubbing', schemaSteps)
    const lineRegistry = new LineSourceRegistry()
    const voiceRegistry = new VoiceSourceRegistry()
    const store = new DubbingStore({
      root: join(config.dataDir, 'dubbings'),
      dubbings: ctx.database.defineTable<DubbingRow>('dubbing_dubbings', dubbingSchema),
      lines: ctx.database.defineTable<LineRow>('dubbing_lines', lineSchema),
      versions: ctx.database.defineTable<VersionRow>('dubbing_line_versions', versionSchema),
      exports: ctx.database.defineTable<ExportRow>('dubbing_exports', exportSchema),
      taskStatus: (taskId) => ctx.task.get(taskId)?.status,
      // 合成中的句子从进行中的合成任务推出：参数里有、还没记为做完的。
      synthesizingLines: (dubbingId) => {
        const lines = new Set<number>()
        for (const task of ctx.task.usersOf({ type: 'dubbing', id: dubbingId })) {
          if (task.type !== 'dubbing') continue
          const found = ctx.task.inspect<SynthesisPayload>(task.id)
          if (!found) continue
          const info = { status: found.task.status, lineIds: found.payload.lineIds, notes: found.notes as SynthesisNotes }
          for (const id of synthesizingLines(info)) lines.add(id)
        }
        return lines
      },
      defaultVoiceSource: (category) => voiceRegistry.first(category === 'convert' ? 'track' : 'line')?.id ?? null,
      activeTaskId: (dubbingId) => {
        const tasks = [
          ...ctx.task.usersOf({ type: 'dubbing', id: dubbingId }),
          ...ctx.task.usersOf({ type: 'dubbing-export', id: dubbingId }),
        ]
        return tasks.length ? Math.min(...tasks.map((task) => task.id)) : null
      },
      voiceSource: (id) => {
        const provider = voiceRegistry.get(id)
        return provider
          ? { id: provider.id, title: provider.title, available: true, scope: provider.scope ?? 'line' }
          : undefined
      },
      checkVoice: (source, line) => voiceRegistry.get(source)?.check(line) ?? null,
    })
    await store.init()
    new DubbingServiceImpl(ctx, lineRegistry, voiceRegistry)

    // 建工程、改工程、导入台词、改台词、预听、导出都只动宿主上的文件，不需要显卡；
    // 环境没就绪时也放行，只有合成要拦。
    ctx.requestGate.exempt(
      ({ method, path }) =>
        (method === 'POST' && path === '/api/dubbings') ||
        (['PATCH', 'DELETE'].includes(method) && /^\/api\/dubbings\/\d+$/.test(path)) ||
        (method === 'POST' && /^\/api\/dubbings\/\d+\/(import|preview|exports)$/.test(path)) ||
        (method === 'PATCH' && /^\/api\/dubbings\/\d+\/lines\/\d+$/.test(path)) ||
        (method === 'POST' && /^\/api\/dubbings\/\d+\/lines\/\d+\/versions\/\d+\/select$/.test(path)),
    )

    const media = config.media ?? defaultMediaTools()
    ctx.task.define(synthesisTask(store, voiceRegistry, media))
    ctx.task.define(exportTask(store, media))
    ctx.task.define(
      recognizeTask(store, lineRegistry, media, (characterId) => ctx.character.getCharacter(characterId)?.language),
    )
    registerRoutes(ctx, { store, lineSources: lineRegistry, voiceSources: voiceRegistry, media })
  },
}
