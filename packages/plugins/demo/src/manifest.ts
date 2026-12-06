import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'demo',
  title: '示例插件',
  version: '0.0.0',
  description: '验证插件开关的示例：接口、页面和数据库连接都应随开关消失或恢复。',
  layer: 'feature',
  dependencies: ['database'],
  apiPrefixes: ['/api/demo'],
  hasClient: true,
  // 只用来验证插件开关，不给用户默认开；测试在自己的配置里显式打开。
  defaultEnabled: false,
}
