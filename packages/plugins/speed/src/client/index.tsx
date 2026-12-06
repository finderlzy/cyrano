// 语速插件的前端入口：往推理页的参数面板放语速控件。插件关掉时控件随之撤下。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { SpeedControl } from './SpeedControl'

export { manifest }

export const plugin = {
  name: 'speed',
  inject: ['inferenceParamControls'],
  apply(ctx: Context): void {
    ctx.inferenceParamControls.add('speed', SpeedControl)
  },
}
