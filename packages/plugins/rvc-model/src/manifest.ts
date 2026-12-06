import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'rvc-model',
  title: 'RVC 模型',
  version: '0.0.0',
  description: '按角色管理 RVC 模型，支持导入外部权重。',
  layer: 'base',
  dependencies: ['database', 'rvc', 'character', 'task'],
  apiPrefixes: ['/api/rvc/models'],
  hasClient: true,
  defaultEnabled: true,
}
