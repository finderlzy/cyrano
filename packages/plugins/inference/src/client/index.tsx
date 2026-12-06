// 推理插件的前端入口：往角色页“模型”里 GSV 那一块放试用区，并提供试用区参数面板的控件登记处。
// 没有单独的推理页；插件关掉，试用区随之消失，语速等调参插件的控件也跟着没有地方放。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { ParamControlsService } from './controls'
import { Trial } from './Trial'

export { manifest }

export const plugin = {
  name: 'inference',
  inject: ['characterSlots'],
  apply(ctx: Context): void {
    const controls = new ParamControlsService(ctx)
    ctx.characterSlots.add('model.gsv.trial', {
      id: 'inference',
      order: 10,
      component: (props) => <Trial {...props} controls={controls} />,
    })
  },
}
