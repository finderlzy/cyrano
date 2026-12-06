import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'training',
  title: '训练',
  version: '0.0.0',
  description: '用角色数据集里已校对的切片做特征提取与训练，成功后自动登记模型；训练页上预留数据集区域。',
  layer: 'feature',
  dependencies: ['database', 'task', 'gsv', 'character', 'gsv-model', 'dataset'],
  apiPrefixes: ['/api/gsv/trainings'],
  hasClient: true,
  defaultEnabled: true,
}
