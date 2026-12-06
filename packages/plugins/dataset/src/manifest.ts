import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dataset',
  title: '数据集',
  version: '0.0.0',
  description: '每个角色一份数据集：素材、版本号、清洗流水线和按切片的人工校对；定义清洗步骤扩展点，清洗步骤插件往里登记步骤。',
  layer: 'feature',
  dependencies: ['database', 'task', 'character'],
  // 素材和切片按编号单独访问，清洗步骤单独列出，所以占四个前缀。
  apiPrefixes: ['/api/datasets', '/api/materials', '/api/slices', '/api/preprocess'],
  hasClient: true,
  defaultEnabled: true,
}
