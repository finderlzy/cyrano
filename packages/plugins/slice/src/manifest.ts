import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'slice',
  title: '切片',
  version: '0.0.0',
  description: '清洗步骤：按停顿把长音频切成一句一段。',
  layer: 'small',
  dependencies: ['dataset', 'compute'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
