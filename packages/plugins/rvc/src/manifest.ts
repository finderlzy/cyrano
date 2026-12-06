import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'rvc',
  title: 'RVC 适配',
  version: '0.0.0',
  description: '封装 RVC 模型识别、训练和变声；所有计算经计算端交给独立的 RVC 环境。',
  layer: 'base',
  dependencies: ['compute'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
