import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'speed',
  title: '语速',
  version: '0.0.0',
  description: '推理调参：调整合成的语速。关掉后按原速合成。',
  layer: 'small',
  dependencies: ['inference'],
  apiPrefixes: [],
  hasClient: true,
  defaultEnabled: true,
}
