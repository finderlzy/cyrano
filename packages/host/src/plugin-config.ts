// 插件开关和插件设置的持久化：读写数据目录下的 plugins.json。
// 用户关掉的插件，重启后还应该是关的；用户手写的设置，宿主原样交给插件。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { PluginManifest } from '@cyrano/shared'

/** 一个插件在配置文件里的那一项。settings 由各插件自己解释，宿主只管读写。 */
export interface PluginConfigEntry {
  enabled: boolean
  settings?: Record<string, unknown>
}

export interface PluginConfigFile {
  version: 1
  plugins: Record<string, PluginConfigEntry>
}

function invalid(file: string, reason: string): Error {
  return new Error(`无法读取插件配置文件 ${file}：${reason}`)
}

// 读配置。文件坏了直接报错，不自动重置。
// 原因：悄悄重置会冲掉用户的全部开关选择，不如停下来让人看一眼。
export function loadPluginConfig(
  file: string,
  manifests: PluginManifest[],
): PluginConfigFile {
  const existed = existsSync(file)
  let config: PluginConfigFile = { version: 1, plugins: {} }

  if (existed) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      throw invalid(file, '不是合法的 JSON')
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalid(file, '顶层必须是对象')
    }
    const plugins = (raw as { plugins?: unknown }).plugins
    if (plugins === null || typeof plugins !== 'object' || Array.isArray(plugins)) {
      throw invalid(file, 'plugins 必须是对象')
    }
    for (const [name, value] of Object.entries(plugins)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw invalid(file, `插件 ${name} 的配置必须是对象`)
      }
      const enabled = (value as { enabled?: unknown }).enabled
      if (typeof enabled !== 'boolean') {
        throw invalid(file, `插件 ${name} 的 enabled 必须是布尔值`)
      }
      const settings = (value as { settings?: unknown }).settings
      if (settings === undefined) {
        config.plugins[name] = { enabled }
        continue
      }
      if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
        throw invalid(file, `插件 ${name} 的 settings 必须是对象`)
      }
      config.plugins[name] = { enabled, settings: settings as Record<string, unknown> }
    }
  }

  // 配置里没出现过的插件（新加的），按清单的默认值补上并写回。
  let changed = !existed
  for (const manifest of manifests) {
    if (config.plugins[manifest.name]) continue
    config.plugins[manifest.name] = { enabled: manifest.defaultEnabled }
    changed = true
  }
  if (changed) savePluginConfig(file, config)
  return config
}

// 先写临时文件再改名。写到一半断电，原文件也还是完整的。
export function savePluginConfig(file: string, config: PluginConfigFile): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
}
