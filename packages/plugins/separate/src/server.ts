// 去背景音：往数据集插件的清洗步骤扩展点登记一步，经计算端在清洗环境里用 BS-Roformer 把人声分出来。
// 文件名不变，上一步的文本按文件名原样传下去。登记随本插件关闭自动撤销。
import type { Context } from 'cordis'
import { pluginAsset } from '@cyrano/server-util'
import { runCleaningScript } from '@cyrano/server-util/cleaning'

const scripts = pluginAsset('separate', 'scripts')

export const plugin = {
  name: 'separate',
  inject: ['dataset', 'compute'],
  apply(ctx: Context): void {
    ctx.dataset.registerStep({
      id: 'separate',
      title: '去背景音',
      description: '把人声从背景音乐和音效里分离出来',
      order: 10,
      skippable: false,
      async run(step) {
        await runCleaningScript(ctx.compute, step, {
          title: '去背景音',
          scripts,
          entry: 'separate.py',
          models: ['clean/uvr5#separate'],
          args: ['{{workspace}}/in', '{{workspace}}/out'],
        })
      },
    })
  },
}
