// 推理参数面板这个界面位置的约定：推理插件的客户端部分提供它，调参插件的客户端部分往里放控件。
// 两边互不引用代码，只认这里的类型。
import type { ComponentType } from 'react'
import type { InferenceParam } from '@cyrano/shared'

export interface InferenceParamControlProps {
  /** 后端 GET /api/inferences/params 给出的参数声明。 */
  param: InferenceParam
  value: number
  onChange(value: number): void
}

export type InferenceParamControl = ComponentType<InferenceParamControlProps>

export interface InferenceParamControls {
  /** 给某个参数放一个控件。登记挂在调用方名下，调用方卸载时自动撤销。没放控件的参数用通用的滑块。 */
  add(name: string, control: InferenceParamControl): void
  get(name: string): InferenceParamControl | undefined
  /** 控件增减时通知。返回取消订阅的函数。 */
  subscribe(listener: () => void): () => void
}

declare module 'cordis' {
  interface Context {
    inferenceParamControls: InferenceParamControls
  }
}
