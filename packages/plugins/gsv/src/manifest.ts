import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'gsv',
  title: 'GSV 适配',
  version: '0.0.0',
  description: '经计算端在 GSV 环境里启停推理服务、合成与切换模型、识别权重版本、做特征提取和训练。',
  layer: 'base',
  dependencies: ['compute'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
