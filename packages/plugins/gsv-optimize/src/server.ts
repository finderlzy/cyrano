// GSV 推理优化插件：往 GSV 适配插件的扩展口登记一份补丁。
//
// 开启就是登记，关闭（或插件卸载）登记随上下文自动撤销，推理服务按原配置重启，等于原版。
// 补丁本体是 scripts/sitecustomize.py：放进推理服务目录，PYTHONPATH 指向该目录，Python 启动时自动导入。
// 批大小改了要重新装载本插件（配置文件改完，关掉再开）。
import { readFileSync } from 'node:fs'
import type { Context } from 'cordis'
import { computePlaceholders, type GsvExtension } from '@cyrano/shared'
import { pluginAsset } from '@cyrano/server-util'
import { resolveBatchSize } from './settings'

export interface GsvOptimizeConfig {
  /** 配置文件里本插件的设置。 */
  settings?: Record<string, unknown>
}

const patchFile = 'sitecustomize.py'
const patchScript = pluginAsset('gsv-optimize', `scripts/${patchFile}`)

/**
 * 组出要登记的扩展。
 * 批大小只走请求参数，管每次合成实际分几批；加速引擎在第一次合成时按它建好。
 * 开 parallel_infer：补丁里的加速引擎走的是并行推理路线，不开就用不上。
 */
export function buildExtension(batchSize: number, script: string): GsvExtension {
  return {
    name: 'gsv-optimize',
    files: { [patchFile]: script },
    vars: {
      PYTHONPATH: computePlaceholders.service,
      CYRANO_GSV_OPTIMIZE: '1',
    },
    requestParams: { batch_size: batchSize, parallel_infer: true },
  }
}

export const plugin = {
  name: 'gsv-optimize',
  inject: ['gsv'],
  apply(ctx: Context, config: GsvOptimizeConfig = {}): void {
    const logger = ctx.logger('gsv-optimize')
    const batchSize = resolveBatchSize(config.settings ?? {}, (message) => logger.warn(message))
    ctx.gsv.registerExtension(buildExtension(batchSize, readFileSync(patchScript, 'utf8')))
  },
}
