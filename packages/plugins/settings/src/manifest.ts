import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'settings',
  title: '设置',
  version: '0.0.0',
  description: '设置页的骨架：导航里的“设置”，预留位置给环境、插件管理等插件放自己的一块。没有接口。',
  layer: 'feature',
  dependencies: [],
  apiPrefixes: [],
  hasClient: true,
  defaultEnabled: true,
}
