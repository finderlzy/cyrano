// 去背景音：往数据集插件的清洗步骤扩展点登记一步（可跳过），经计算端在清洗环境里用 BS-Roformer 把人声分出来。
// 文件名不变，上一步的文本按文件名原样传下去。登记随本插件关闭自动撤销。
import type { Context } from 'cordis'
import { pluginAsset } from '@cyrano/server-util'
import { runCleaningScript, runCleaningScriptMany } from '@cyrano/server-util/cleaning'

const scripts = pluginAsset('separate', 'scripts')

// 一份素材和一批素材用同一个脚本：输入目录里放文件就是一份，放子目录就是一批。
const script = {
  title: '去背景音',
  scripts,
  entry: 'separate.py',
  models: ['clean/uvr5#separate'],
  args: ['{{workspace}}/in', '{{workspace}}/out'],
}

export const plugin = {
  name: 'separate',
  inject: ['dataset', 'compute'],
  apply(ctx: Context): void {
    ctx.dataset.registerStep({
      id: 'separate',
      title: '去背景音',
      description: '把人声从背景音乐和音效里分离出来；素材本身没有背景音（比如自己录的干声）可以跳过',
      order: 10,
      skippable: true,
      async run(step) {
        await runCleaningScript(ctx.compute, step, script)
      },
      // 一次处理多份素材：脚本只起一次，模型只加载一次；做完一份就交回一份。
      async runMany(batch) {
        await runCleaningScriptMany(ctx.compute, batch, script)
      },
    })
  },
}
