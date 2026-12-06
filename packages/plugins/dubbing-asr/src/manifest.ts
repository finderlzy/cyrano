import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dubbing-asr',
  title: '识别生成台词',
  version: '0.0.0',
  description: '把语音识别登记成配音插件的一个台词来源：从视频的音轨识别出每句的时间和文字，生成台词表。',
  layer: 'small',
  dependencies: ['dubbing', 'asr'],
  apiPrefixes: [],
  hasClient: true,
  defaultEnabled: true,
}
