import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dubbing-script',
  title: '拆文稿',
  version: '0.0.0',
  description: '把一篇文稿按句拆成台词表，挂在配音插件的台词来源扩展点上。',
  layer: 'small',
  dependencies: ['dubbing'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
