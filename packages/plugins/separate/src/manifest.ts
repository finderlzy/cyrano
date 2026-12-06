import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'separate',
  title: '去背景音',
  version: '0.0.0',
  description: '清洗步骤：把人声从背景音乐和音效里分离出来。',
  layer: 'small',
  dependencies: ['dataset', 'compute'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
