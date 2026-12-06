import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dereverb',
  title: '去混响',
  version: '0.0.0',
  description: '清洗步骤（可跳过）：去掉人声里的混响和回声。关掉后流水线跳过这一步。',
  layer: 'small',
  dependencies: ['dataset', 'compute'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
