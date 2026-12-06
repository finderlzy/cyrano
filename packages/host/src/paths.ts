// 运行目录的布局：各类文件放在哪。
// 集中在一处算出来，其他地方不自己拼路径。GSV 源码、环境和模型都在计算容器的镜像里，宿主一侧只有这两项。
import { dirname, join, resolve } from 'node:path'

export interface RuntimePaths {

  /** Cyrano 根目录。 */
  root: string

  /** 用户数据：素材、模型、参考音频、推理结果、元数据库、插件配置。 */
  data: string

  /** 宿主一侧的中间产物，随时可清；清洗和训练的暂存目录在这里。 */
  work: string
}

export interface RuntimePathOptions {
  rootDir?: string
  dataDir?: string
  /** 中间产物目录；不给就在根目录下。 */
  workDir?: string
}

// 数据目录可以单独指定，方便把用户数据放到别的盘。
// 没指定根目录时，取数据目录的上一级。
export function resolveRuntimePaths(options: RuntimePathOptions = {}): RuntimePaths {
  const data = resolve(options.dataDir ?? join(options.rootDir ?? process.cwd(), 'data'))
  const root = resolve(options.rootDir ?? dirname(data))
  return { root, data, work: resolve(options.workDir ?? join(root, 'work')) }
}
