// 识别生成台词插件的前端入口：把识别按钮放进配音页的台词来源位置。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { RecognizeImport } from './RecognizeImport'

export { manifest }

export const plugin = {
  name: 'dubbing-asr',
  inject: ['dubbingLineSources'],
  apply(ctx: Context): void {
    ctx.dubbingLineSources.add('asr', { Import: RecognizeImport })
  },
}
