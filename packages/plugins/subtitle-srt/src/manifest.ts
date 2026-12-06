import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'subtitle-srt',
  title: '导入 srt',
  version: '0.0.0',
  description: '把 srt 字幕解析成台词表，挂在配音插件的台词来源扩展点上。',
  layer: 'small',
  dependencies: ['dubbing'],
  apiPrefixes: [],
  hasClient: true,
  defaultEnabled: true,
}
