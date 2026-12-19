// TTS 声音来源插件的前端入口：把默认声音和逐句面板里的模型、参考音频、语速放进配音页。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { Defaults, Line, Summary } from './VoiceControls'

export { manifest }

export const plugin = {
  name: 'dubbing-gsv',
  inject: ['dubbingVoiceSources'],
  apply(ctx: Context): void {
    ctx.dubbingVoiceSources.add('gsv', { Defaults, Line, Summary })
  },
}
