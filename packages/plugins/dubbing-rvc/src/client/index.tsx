// RVC 变声插件的前端入口：把变声设置放进配音页顶部“更改”里。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { Defaults, Line, Summary } from './VoiceControls'

export { manifest }

export const plugin = {
  name: 'dubbing-rvc',
  inject: ['dubbingVoiceSources'],
  apply(ctx: Context): void {
    ctx.dubbingVoiceSources.add('rvc', { Defaults, Line, Summary })
  },
}
