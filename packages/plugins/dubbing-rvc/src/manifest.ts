import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dubbing-rvc',
  title: 'RVC 逐句变声',
  version: '0.0.0',
  description: '把 RVC 变声登记成配音插件的一个声音来源：整条音轨变声一次，再按台词切成每句的声音。',
  layer: 'small',
  dependencies: ['dubbing', 'rvc', 'rvc-model', 'character'],
  apiPrefixes: [],
  hasClient: true,
  defaultEnabled: true,
}
