import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'asr',
  title: '语音识别',
  version: '0.0.0',
  description: '清洗步骤：识别每段切片的文本，中文和日语各用效果更好的模型。',
  layer: 'small',
  dependencies: ['dataset', 'compute'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
