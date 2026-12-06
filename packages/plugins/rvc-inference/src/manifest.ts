import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'rvc-inference',
  title: 'RVC 推理',
  version: '0.0.0',
  description: '上传音频并通过任务队列执行 RVC 变声。',
  layer: 'feature',
  dependencies: ['database', 'task', 'compute', 'rvc', 'rvc-model', 'character'],
  apiPrefixes: ['/api/rvc/inferences'],
  hasClient: true,
  defaultEnabled: true,
}
