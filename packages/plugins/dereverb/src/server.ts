// 去混响：往数据集插件的清洗步骤扩展点登记一步（可跳过），经计算端在清洗环境里用 VR-DeEchoDeReverb 处理人声。
// 关掉本插件，登记随之撤销，步骤列表和之后的清洗流水线里都不再有这一步。
import type { Context } from 'cordis'
import { pluginAsset } from '@cyrano/server-util'
import { runCleaningScript } from '@cyrano/server-util/cleaning'

const scripts = pluginAsset('dereverb', 'scripts')

export const plugin = {
  name: 'dereverb',
  inject: ['dataset', 'compute'],
  apply(ctx: Context): void {
    ctx.dataset.registerStep({
      id: 'dereverb',
      title: '去混响',
      description: '去掉人声里的混响和回声；素材本身很干净时可以跳过',
      order: 20,
      skippable: true,
      async run(step) {
        await runCleaningScript(ctx.compute, step, {
          title: '去混响',
          scripts,
          entry: 'dereverb.py',
          models: ['clean/uvr5#dereverb'],
          args: ['{{workspace}}/in', '{{workspace}}/out'],
        })
      },
    })
  },
}
