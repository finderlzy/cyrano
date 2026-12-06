import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'gsv-model',
  title: 'GSV 模型',
  version: '0.0.0',
  description: 'GSV 的模型与参考音频：按角色管理、导入模型、登记参考音频，记下训练所基于的数据集版本。',
  layer: 'base',
  dependencies: ['database', 'gsv', 'character'],
  // GSV 的接口统一放在 /api/gsv/ 下，各插件各占一个前缀，不能重叠。
  apiPrefixes: ['/api/gsv/models', '/api/gsv/references', '/api/gsv/last-used'],
  hasClient: true,
  defaultEnabled: true,
}
