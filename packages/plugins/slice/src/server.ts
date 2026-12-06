// 切片：往数据集插件的清洗步骤扩展点登记一步，经计算端在清洗环境里按停顿把长音频切成一句一段。
// 切分工具从 GSV 搬到本插件的脚本目录里。切开后文件名变了，上一步的文本不再对得上，所以不往下传文本。
import type { Context } from 'cordis'
import { pluginAsset } from '@cyrano/server-util'
import { runCleaningScript } from '@cyrano/server-util/cleaning'

const scripts = pluginAsset('slice', 'scripts')

export const plugin = {
  name: 'slice',
  inject: ['dataset', 'compute'],
  apply(ctx: Context): void {
    ctx.dataset.registerStep({
      id: 'slice',
      title: '切片',
      description: '按停顿把长音频切成一句一段',
      order: 30,
      skippable: false,
      async run(step) {
        await runCleaningScript(ctx.compute, step, {
          title: '切片',
          scripts,
          entry: 'slice.py',
          args: ['{{workspace}}/in', '{{workspace}}/out'],
        })
        return { texts: {} }
      },
    })
  },
}
