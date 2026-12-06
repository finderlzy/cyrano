import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dubbing-gsv',
  title: 'GSV 逐句合成',
  version: '0.0.0',
  description: '把 GSV 合成登记成配音插件的一个声音来源：一批句子只拉起一次推理服务，逐句合成。',
  layer: 'small',
  dependencies: ['dubbing', 'gsv', 'gsv-model', 'character'],
  apiPrefixes: [],
  hasClient: true,
  defaultEnabled: true,
}
