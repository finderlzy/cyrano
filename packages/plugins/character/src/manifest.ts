import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'character',
  title: '角色',
  version: '0.0.0',
  description: '角色的管理（名字、语言、备注）；提供让其他插件参与连带删除的办法。',
  layer: 'base',
  dependencies: ['database'],
  apiPrefixes: ['/api/characters'],
  hasClient: true,
  defaultEnabled: true,
}
