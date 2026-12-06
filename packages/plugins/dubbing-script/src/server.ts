// 拆文稿插件的后端：把按句拆文稿登记成配音插件的一个台词来源。没有自己的接口。
// 文稿没有时间，句子的先后和时间由配音插件按合成出来的长短依次排。
import type { Context } from 'cordis'
import { splitScript } from './split'

export const plugin = {
  name: 'dubbing-script',
  inject: ['dubbing'],
  apply(ctx: Context): void {
    ctx.dubbing.registerLineSource({
      id: 'script',
      title: '拆文稿',
      description: '把一篇文稿按句末标点和换行拆成台词表。',
      input: 'text',
      extensions: ['.txt'],
      split: splitScript,
    })
  },
}
