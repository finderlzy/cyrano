// 导入 srt 插件的后端：把 srt 解析登记成配音插件的一个台词来源。没有自己的接口。
import type { Context } from 'cordis'
import { parseSrt } from './parse'

export const plugin = {
  name: 'subtitle-srt',
  inject: ['dubbing'],
  apply(ctx: Context): void {
    ctx.dubbing.registerLineSource({
      id: 'srt',
      title: '导入 srt',
      description: '上传 srt 字幕，按时间生成台词表。',
      extensions: ['.srt'],
      parse: (content) => parseSrt(content),
    })
  },
}
