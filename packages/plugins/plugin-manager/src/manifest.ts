import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'plugin-manager',
  title: '插件管理',
  version: '0.0.0',
  description: '列出插件、开关插件、提示连带影响。',
  layer: 'feature',
  // 用到的 server 和 pluginHost 由宿主直接提供，不是插件，所以这里为空。
  dependencies: [],
  apiPrefixes: ['/api/plugins'],
  hasClient: true,
  defaultEnabled: true,
}
