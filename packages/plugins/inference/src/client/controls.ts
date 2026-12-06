// 推理参数面板的控件登记处：调参插件的客户端部分往这里放控件，推理页按参数名取用。
// 登记挂在调用方名下，调参插件卸载时控件自动撤下。
import { Service, type Context } from 'cordis'
import type { InferenceParamControl, InferenceParamControls } from '@cyrano/client-util'

export class ParamControlsService extends Service implements InferenceParamControls {
  private readonly controls = new Map<string, InferenceParamControl>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'inferenceParamControls')
  }

  // this.ctx 是调用方插件的上下文，所以撤销动作归调用方。
  add(name: string, control: InferenceParamControl): void {
    this.ctx.effect(() => {
      this.controls.set(name, control)
      this.notify()
      return () => {
        // 同名的被别人重新放过，就不要误删别人的。
        if (this.controls.get(name) !== control) return
        this.controls.delete(name)
        this.notify()
      }
    }, `inferenceParamControls.add(${name})`)
  }

  get(name: string): InferenceParamControl | undefined {
    return this.controls.get(name)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}
