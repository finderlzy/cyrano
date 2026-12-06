import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'dubbing',
  title: '配音',
  version: '0.0.0',
  description: '配音工程、台词表、时间轴、预听、混音与导出；定义台词来源和声音来源两个扩展点。',
  layer: 'feature',
  dependencies: ['database', 'task', 'character'],
  apiPrefixes: ['/api/dubbings'],
  hasClient: true,
  defaultEnabled: true,
}
