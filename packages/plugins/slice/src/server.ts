// 切片：往数据集插件的清洗步骤扩展点登记一步，经计算端在清洗环境里按停顿把长音频切成一句一段。
// 切分工具从 GSV 搬到本插件的脚本目录里。切开后文件名变了，上一步的文本不再对得上，所以不往下传文本。
import type { Context } from 'cordis'
import { pluginAsset } from '@cyrano/server-util'
import { runCleaningScript, runCleaningScriptMany } from '@cyrano/server-util/cleaning'

const scripts = pluginAsset('slice', 'scripts')

// 一份素材和一批素材用同一个脚本：输入目录里放文件就是一份，放子目录就是一批。
const script = {
  title: '切片',
  scripts,
  entry: 'slice.py',
  args: ['{{workspace}}/in', '{{workspace}}/out'],
}

export const plugin = {
  name: 'slice',
  inject: ['dataset', 'compute'],
  apply(ctx: Context): void {
    ctx.dataset.registerStep({
      id: 'slice',
      title: '切片',
      description: '按停顿把长音频切成一句一段',
      order: 30,
      skippable: true,
      async run(step) {
        await runCleaningScript(ctx.compute, step, script)
        return { texts: {} }
      },
      // 一次处理多份素材：脚本只起一次，模型只加载一次；做完一份就交回一份。
      async runMany(batch) {
        await runCleaningScriptMany(ctx.compute, batch, script)
      },
    })
  },
}
