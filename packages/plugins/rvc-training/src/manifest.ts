import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'rvc-training',
  title: 'RVC 训练',
  version: '0.0.0',
  description: '按角色数据集快照排队训练 RVC 模型，并记录训练参数和数据集版本。',
  layer: 'feature',
  dependencies: ['database', 'task', 'compute', 'rvc', 'rvc-model', 'character', 'dataset'],
  apiPrefixes: ['/api/rvc/trainings'],
  hasClient: true,
  defaultEnabled: true,
}
