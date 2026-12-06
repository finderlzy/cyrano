// 插件清单：一个插件对外的自我介绍。
// 宿主只看清单就能决定装载顺序、能否开关、接口归谁，不需要运行插件代码。
// 三层，只能往下依赖：基础服务 ← 功能 ← 小功能。
// 分层是为了让“关掉一个插件会连带关掉谁”始终可预测。
export type PluginLayer = 'base' | 'feature' | 'small'

export const pluginLayerLabels: Record<PluginLayer, string> = {
  base: '基础服务',
  feature: '功能',
  small: '小功能',
}

export interface PluginManifest {
  
  /** 固定英文名，插件的唯一标识。 */
  name: string
  title: string
  version: string
  description: string
  layer: PluginLayer

  /** 依赖的插件名。 */
  dependencies: string[]

  /** 该插件提供的接口前缀，用于插件关闭后仍能返回 409。 */
  apiPrefixes: string[]
  /** 有没有前端部分。前端据此决定要不要加载它的页面。 */
  hasClient: boolean
  /** 首次启动时是否开启。之后以配置文件为准。 */
  defaultEnabled: boolean
}

/** 插件对外展示的状态。enabled 是用户想要的，running 是实际是否在跑。 */
export interface PluginSummary {
  name: string
  title: string
  version: string
  description: string
  layer: PluginLayer
  enabled: boolean
  running: boolean
  dependencies: string[]
}
