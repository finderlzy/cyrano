import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'task',
  title: '任务队列',
  version: '0.0.0',
  description: '长任务排队、显卡互斥、任务持久化；清洗、训练、推理在这里登记任务类型。',
  layer: 'base',
  dependencies: ['database'],
  apiPrefixes: ['/api/tasks'],
  hasClient: true,
  defaultEnabled: true,
}
