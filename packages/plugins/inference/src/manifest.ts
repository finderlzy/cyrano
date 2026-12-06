import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'inference',
  title: '推理',
  version: '0.0.0',
  description: '选角色、模型和参考音频合成语音；定义推理参数扩展点，调参插件往里登记参数。',
  layer: 'feature',
  dependencies: ['database', 'task', 'gsv', 'character', 'gsv-model'],
  apiPrefixes: ['/api/gsv/inferences'],
  hasClient: true,
  defaultEnabled: true,
}
