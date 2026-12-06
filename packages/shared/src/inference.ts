// 推理插件的共享约定：推理记录和可调参数的形状（前后端共用），以及推理参数扩展点。
// 调参插件只依赖这里的接口，不引用推理插件的代码。
import type { GsvSynthesisOptions } from './gsv'
import type { Language } from './character'
import type { TaskStatus } from './task'

/** 合成语言：角色的语言之外，还接受 auto（自动识别）。 */
export type InferenceLanguage = Language | 'auto'
export const inferenceLanguages: readonly InferenceLanguage[] = ['zh', 'ja', 'auto']

/** GET /api/gsv/inferences/params 里的一项：一个调参插件声明的参数。 */
export interface InferenceParam {
  /** 参数名，也是发起推理时 params 里的键。 */
  name: string
  title: string
  description: string
  /** 首版只有数值参数。 */
  type: 'number'
  min: number
  max: number
  step: number
  default: number
  /** 声明它的插件。 */
  plugin: string | null
}

/** 一条推理记录。 */
export interface Inference {
  id: number
  characterId: number
  modelId: number
  referenceId: number
  text: string
  language: InferenceLanguage
  /** 发起时传的调参，原样保存；没传的不在里面。 */
  params: Record<string, number>
  taskId: number
  /** 所属任务当前的状态；成功后才有音频。 */
  status: TaskStatus
  createdAt: string
}

/** 调参插件在合成前拿到的东西。 */
export interface InferenceParamApplyContext {
  /** 这次推理里该参数的值；没传就是默认值。 */
  value: number
  /** 交给 GSV 适配插件的合成参数，调参插件往里填自己负责的那项。 */
  options: GsvSynthesisOptions
}

/** 调参插件登记的一个参数：声明、取值范围、默认值，以及合成前怎么填进合成参数。 */
export interface InferenceParamProvider {
  name: string
  title: string
  description: string
  min: number
  max: number
  step: number
  default: number
  apply(context: InferenceParamApplyContext): void
}

export interface InferenceService {
  /**
   * 登记一个参数。登记挂在调用方名下，调用方关闭时自动撤销：
   * 参数从参数列表里消失，再传它返回 422，合成时不再填它，由 GSV 取默认值。
   * 同名的参数只能有一个。
   */
  registerParam(provider: InferenceParamProvider): void
  /** 当前登记着的参数，按登记先后排列。 */
  params(): InferenceParam[]
}

declare module 'cordis' {
  interface Context {
    inference: InferenceService
  }
}
