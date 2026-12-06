// 导入 srt 插件的前端入口：把导入界面放进配音页的台词来源位置。
import type { Context } from 'cordis'
import { manifest } from '../manifest'
import { SrtImport } from './SrtImport'

export { manifest }

export const plugin = {
  name: 'subtitle-srt',
  inject: ['dubbingLineSources'],
  apply(ctx: Context): void {
    ctx.dubbingLineSources.add('srt', { Import: SrtImport })
  },
}
