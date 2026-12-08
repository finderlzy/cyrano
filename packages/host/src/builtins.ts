// 内置插件名单。宿主认识哪些插件，全由这张表决定。
// 现阶段写死在代码里，不做自动发现。
import { join } from 'node:path'
import { manifest as databaseManifest, plugin as databasePlugin } from '@cyrano/plugin-database'
import { manifest as computeManifest, plugin as computePlugin, type ComputePluginConfig } from '@cyrano/plugin-compute'
import { manifest as environmentManifest, plugin as environmentPlugin } from '@cyrano/plugin-environment'
import type { EnvironmentCheck } from '@cyrano/plugin-environment/types'
import { manifest as gsvManifest, plugin as gsvPlugin, type GsvPluginConfig } from '@cyrano/plugin-gsv'
import { manifest as gsvOptimizeManifest, plugin as gsvOptimizePlugin } from '@cyrano/plugin-gsv-optimize'
import { manifest as rvcManifest, plugin as rvcPlugin } from '@cyrano/plugin-rvc'
import { manifest as rvcModelManifest, plugin as rvcModelPlugin } from '@cyrano/plugin-rvc-model'
import { manifest as rvcTrainingManifest, plugin as rvcTrainingPlugin } from '@cyrano/plugin-rvc-training'
import { manifest as rvcInferenceManifest, plugin as rvcInferencePlugin } from '@cyrano/plugin-rvc-inference'
import { manifest as taskManifest, plugin as taskPlugin } from '@cyrano/plugin-task'
import { manifest as characterManifest, plugin as characterPlugin } from '@cyrano/plugin-character'
import { manifest as gsvModelManifest, plugin as gsvModelPlugin } from '@cyrano/plugin-gsv-model'
import { manifest as inferenceManifest, plugin as inferencePlugin } from '@cyrano/plugin-inference'
import { manifest as speedManifest, plugin as speedPlugin } from '@cyrano/plugin-speed'
import { manifest as datasetManifest, plugin as datasetPlugin } from '@cyrano/plugin-dataset'
import { manifest as separateManifest, plugin as separatePlugin } from '@cyrano/plugin-separate'
import { manifest as dereverbManifest, plugin as dereverbPlugin } from '@cyrano/plugin-dereverb'
import { manifest as sliceManifest, plugin as slicePlugin } from '@cyrano/plugin-slice'
import { manifest as asrManifest, plugin as asrPlugin } from '@cyrano/plugin-asr'
import { manifest as trainingManifest, plugin as trainingPlugin } from '@cyrano/plugin-training'
import { manifest as dubbingManifest, plugin as dubbingPlugin } from '@cyrano/plugin-dubbing'
import { manifest as subtitleSrtManifest, plugin as subtitleSrtPlugin } from '@cyrano/plugin-subtitle-srt'
import { manifest as dubbingScriptManifest, plugin as dubbingScriptPlugin } from '@cyrano/plugin-dubbing-script'
import { manifest as dubbingGsvManifest, plugin as dubbingGsvPlugin } from '@cyrano/plugin-dubbing-gsv'
import { manifest as dubbingAsrManifest, plugin as dubbingAsrPlugin } from '@cyrano/plugin-dubbing-asr'
import { manifest as dubbingRvcManifest, plugin as dubbingRvcPlugin } from '@cyrano/plugin-dubbing-rvc'
import { manifest as managerManifest, plugin as managerPlugin } from '@cyrano/plugin-manager'
import { manifest as settingsManifest, plugin as settingsPlugin } from '@cyrano/plugin-settings'
import { manifest as demoManifest, plugin as demoPlugin } from '@cyrano/plugin-demo'
import type { MediaTools } from '@cyrano/server-util/media'
import type { PluginDefinition } from './plugin-runtime'

export interface BuiltinOptions {
  /** 换一个环境检测函数；不给就问计算端“计算容器里的 GSV 环境能不能用”。测试用它让环境随意就绪或没就绪。 */
  environmentCheck?: EnvironmentCheck
  /** GSV 适配插件的启停时限和推理服务的空闲时长；插件设置里的 idleSeconds 优先。 */
  gsv?: GsvPluginConfig
  /** 计算端：计算容器的地址、多久问一次。插件设置里的 url 优先。 */
  compute?: ComputePluginConfig
  /** 宿主一侧的 ffmpeg 和 ffprobe。测试换成替身。 */
  media?: MediaTools
  /** 默认打开示例插件。它平时默认关闭，只有依赖它的测试需要。 */
  enableDemo?: boolean
}

export function createBuiltinPlugins(options: BuiltinOptions = {}): PluginDefinition[] {
  return [
    {
      manifest: databaseManifest,
      plugin: databasePlugin,
      // 数据库文件放哪由宿主给，插件自己不决定路径。
      config: (env) => ({ file: join(env.dataDir, 'cyrano.sqlite') }),
    },
    {
      manifest: computeManifest,
      plugin: computePlugin,
      // 地址：设置页保存的（存在 plugins.json 里）最优先；其次是代码里给的、环境变量（服务器容器里由编排文件给）；再没有就用本机起的计算容器。
      // 地址后面可以接 #口令。保存在这里的是整串，所以 plugins.json 里有口令，数据目录不要外传。
      config: (env, settings): ComputePluginConfig => ({
        ...(process.env.CYRANO_COMPUTE_URL ? { url: process.env.CYRANO_COMPUTE_URL } : {}),
        ...options.compute,
        ...(typeof settings.url === 'string' && settings.url ? { saved: settings.url } : {}),
        persist: (saved) => env.saveSettings?.('compute', 'url', saved),
      }),
    },
    { manifest: rvcManifest, plugin: rvcPlugin },
    {
      manifest: rvcModelManifest,
      plugin: rvcModelPlugin,
      config: (env) => ({ dataDir: env.dataDir }),
    },
    {
      manifest: rvcTrainingManifest,
      plugin: rvcTrainingPlugin,
      config: (env) => ({ workDir: env.paths.work }),
    },
    {
      manifest: rvcInferenceManifest,
      plugin: rvcInferencePlugin,
      config: (env) => ({ dataDir: env.dataDir, media: options.media }),
    },
    {
      manifest: environmentManifest,
      plugin: environmentPlugin,
      config: () => ({ check: options.environmentCheck }),
    },
    {
      manifest: gsvManifest,
      plugin: gsvPlugin,
      config: (_env, settings) => ({
        ...options.gsv,
        ...(typeof settings.idleSeconds === 'number' && settings.idleSeconds > 0 ? { idleMs: settings.idleSeconds * 1000 } : {}),
      }),
    },
    // GSV 推理优化：往 GSV 适配插件登记补丁，批大小取自它的设置。
    {
      manifest: gsvOptimizeManifest,
      plugin: gsvOptimizePlugin,
      config: (_env, settings) => ({ settings }),
    },
    {
      manifest: taskManifest,
      plugin: taskPlugin,
      config: (env) => ({ dataDir: env.dataDir }),
    },
    {
      manifest: characterManifest,
      plugin: characterPlugin,
    },
    {
      manifest: gsvModelManifest,
      plugin: gsvModelPlugin,
      config: (env) => ({ dataDir: env.dataDir, media: options.media }),
    },
    {
      manifest: inferenceManifest,
      plugin: inferencePlugin,
      config: (env, settings) => ({ dataDir: env.dataDir, settings }),
    },
    {
      manifest: speedManifest,
      plugin: speedPlugin,
    },
    {
      manifest: datasetManifest,
      plugin: datasetPlugin,
      config: (env) => ({ dataDir: env.dataDir, workDir: env.paths.work, media: options.media }),
    },
    // 四个清洗步骤，各是一个小功能插件；在流水线里的先后由它们各自声明。
    { manifest: separateManifest, plugin: separatePlugin },
    { manifest: dereverbManifest, plugin: dereverbPlugin },
    { manifest: sliceManifest, plugin: slicePlugin },
    { manifest: asrManifest, plugin: asrPlugin },
    {
      manifest: trainingManifest,
      plugin: trainingPlugin,
      config: (env) => ({ workDir: env.paths.work }),
    },
    {
      manifest: dubbingManifest,
      plugin: dubbingPlugin,
      config: (env) => ({ dataDir: env.dataDir, media: options.media }),
    },
    { manifest: subtitleSrtManifest, plugin: subtitleSrtPlugin },
    { manifest: dubbingScriptManifest, plugin: dubbingScriptPlugin },
    { manifest: dubbingGsvManifest, plugin: dubbingGsvPlugin },
    // 变声配音的两个来源：识别生成台词，RVC 变声。
    { manifest: dubbingAsrManifest, plugin: dubbingAsrPlugin },
    { manifest: dubbingRvcManifest, plugin: dubbingRvcPlugin },
    {
      manifest: managerManifest,
      plugin: managerPlugin,
    },
    // 设置页的骨架，只在浏览器里拼装，没有接口。
    { manifest: settingsManifest, plugin: settingsPlugin },
    {
      manifest: options.enableDemo ? { ...demoManifest, defaultEnabled: true } : demoManifest,
      plugin: demoPlugin,
    },
  ]
}

export const builtinPlugins: PluginDefinition[] = createBuiltinPlugins()
