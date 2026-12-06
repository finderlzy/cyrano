import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginManifest } from '@cyrano/shared'
import { loadPluginConfig, savePluginConfig } from '@cyrano/host/plugin-config'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function tempFile() {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-config-'))
  dirs.push(dir)
  return join(dir, 'plugins.json')
}

function manifest(name: string, defaultEnabled = true): PluginManifest {
  return {
    name,
    title: name,
    version: '0.0.0',
    description: '',
    layer: 'feature',
    dependencies: [],
    apiPrefixes: [],
    hasClient: false,
    defaultEnabled,
  }
}

describe('插件配置文件', () => {
  it('首次运行按清单生成默认配置', async () => {
    const file = await tempFile()
    const config = loadPluginConfig(file, [manifest('a'), manifest('b', false)])
    expect(config.plugins).toEqual({ a: { enabled: true }, b: { enabled: false } })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(config)
  })

  it('补齐新增插件，保留未知插件', async () => {
    const file = await tempFile()
    await writeFile(
      file,
      JSON.stringify({ version: 1, plugins: { old: { enabled: false } } }),
      'utf8',
    )
    const config = loadPluginConfig(file, [manifest('a')])
    expect(config.plugins).toEqual({
      old: { enabled: false },
      a: { enabled: true },
    })
  })

  it('保留手写的开关状态', async () => {
    const file = await tempFile()
    await writeFile(
      file,
      JSON.stringify({ version: 1, plugins: { a: { enabled: false } } }),
      'utf8',
    )
    const config = loadPluginConfig(file, [manifest('a')])
    expect(config.plugins.a).toEqual({ enabled: false })
  })

  it('配置不是合法 JSON 时给出明确错误', async () => {
    const file = await tempFile()
    await writeFile(file, '{ nope', 'utf8')
    expect(() => loadPluginConfig(file, [manifest('a')])).toThrowError(/plugins\.json/)
  })

  it('保存后能重新读回', async () => {
    const file = await tempFile()
    const config = loadPluginConfig(file, [manifest('a')])
    config.plugins.a = { enabled: false }
    savePluginConfig(file, config)
    expect(loadPluginConfig(file, [manifest('a')]).plugins.a).toEqual({ enabled: false })
  })

  it('插件可以带一份设置，原样读回', async () => {
    const file = await tempFile()
    await writeFile(
      file,
      JSON.stringify({ version: 1, plugins: { a: { enabled: true, settings: { retentionDays: 3 } } } }),
      'utf8',
    )
    const config = loadPluginConfig(file, [manifest('a')])
    expect(config.plugins.a).toEqual({ enabled: true, settings: { retentionDays: 3 } })
    savePluginConfig(file, config)
    expect(loadPluginConfig(file, [manifest('a')]).plugins.a).toEqual({ enabled: true, settings: { retentionDays: 3 } })
  })

  it('设置不是对象时给出明确错误', async () => {
    const file = await tempFile()
    await writeFile(
      file,
      JSON.stringify({ version: 1, plugins: { a: { enabled: true, settings: 3 } } }),
      'utf8',
    )
    expect(() => loadPluginConfig(file, [manifest('a')])).toThrowError(/settings/)
  })
})
