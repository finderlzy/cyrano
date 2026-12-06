// 插件资源的定位：资源在各插件包内，服务器容器里也是同样的布局。
import { fileURLToPath } from 'node:url'

/** 取插件自带文件的绝对路径。relative 相对插件包根目录，例如 scripts/asr.py。 */
export function pluginAsset(plugin: string, relative: string): string {
  // 本文件在 packages/server-util/src/ 下，往上两级是 packages/。
  return fileURLToPath(new URL(`../../plugins/${plugin}/${relative}`, import.meta.url))
}
