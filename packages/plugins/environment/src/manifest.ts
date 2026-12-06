import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'environment',
  title: '环境',
  version: '0.0.0',
  description: '环境在计算容器的镜像里；这里只显示计算端报告的就绪情况，没就绪时拦下需要计算的操作。',
  layer: 'base',
  dependencies: [],
  apiPrefixes: ['/api/environment'],
  hasClient: true,
  defaultEnabled: true,
}
