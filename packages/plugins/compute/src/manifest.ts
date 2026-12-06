import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'compute',
  title: '计算端',
  version: '0.0.0',
  description: '经网络把要用显卡的计算交给计算容器：跑脚本、传文件、缓存模型、常驻进程；设置里填计算容器的地址。',
  layer: 'base',
  dependencies: [],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
