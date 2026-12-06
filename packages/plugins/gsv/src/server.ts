// GSV 适配插件的后端：把管理器挂成 ctx.gsv 服务。没有面向前端的接口。
// 计算都经计算端交给计算容器；插件关闭时停掉推理服务、中止正在跑的特征提取和训练。
import { Service, type Context } from 'cordis'
import type { GsvExtension, GsvFeatureInput, GsvModel, GsvService, GsvSynthesisRequest, GsvTrainInput } from '@cyrano/shared'
import { GsvManager } from './manager'

export interface GsvPluginConfig {
  /** 等推理服务就绪最多多久，默认三分钟。 */
  startTimeoutMs?: number
  /** 推理服务空闲多久自动停，毫秒，默认十分钟。插件设置里的 idleSeconds 优先。 */
  idleMs?: number
}

class GsvServiceImpl extends Service implements GsvService {
  constructor(
    ctx: Context,
    private readonly manager: GsvManager,
  ) {
    super(ctx, 'gsv')
  }

  // this.ctx 是调用方（扩展所在插件）的上下文：登记归它，它关闭时自动撤销。
  registerExtension(extension: GsvExtension): void {
    this.ctx.effect(() => this.manager.addExtension(extension), `gsv.extension(${extension.name})`)
  }

  status() {
    return this.manager.status()
  }
  start(model: GsvModel) {
    return this.manager.start(model)
  }
  stop() {
    return this.manager.stop()
  }
  loadModel(model: GsvModel) {
    return this.manager.loadModel(model)
  }
  synthesize(request: GsvSynthesisRequest) {
    return this.manager.synthesize(request)
  }
  identifyWeights(model: Pick<GsvModel, 'gptPath' | 'sovitsPath'>) {
    return this.manager.identifyWeights(model)
  }
  extractFeatures(input: GsvFeatureInput) {
    return this.manager.extractFeatures(input)
  }
  trainSovits(input: GsvTrainInput) {
    return this.manager.trainSovits(input)
  }
  trainGpt(input: GsvTrainInput) {
    return this.manager.trainGpt(input)
  }
}

export const plugin = {
  name: 'gsv',
  inject: ['compute'],
  apply(ctx: Context, config: GsvPluginConfig = {}): void {
    const manager = new GsvManager({
      compute: () => ctx.compute,
      idleMs: config?.idleMs ?? 10 * 60_000,
      startTimeoutMs: config?.startTimeoutMs,
    })
    ctx.effect(() => () => manager.dispose(), 'gsv.manager')
    new GsvServiceImpl(ctx, manager)
  },
}
