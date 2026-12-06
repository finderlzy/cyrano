import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'database',
  title: '数据库',
  version: '0.0.0',
  description: '元数据库，各插件在上面建自己的表。',
  layer: 'base',
  dependencies: [],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
