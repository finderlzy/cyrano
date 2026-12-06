import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, type Plugin } from 'cordis'
import type { PluginLayer, PluginManifest } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { resolveRuntimePaths } from '@cyrano/host/paths'
import {
  PluginRuntime,
  validatePluginDefinitions,
  type PluginDefinition,
} from '@cyrano/host/plugin-runtime'
import { loadPluginConfig } from '@cyrano/host/plugin-config'

const dirs: string[] = []
const runtimes: PluginRuntime[] = []

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close()
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

function manifest(
  name: string,
  layer: PluginLayer = 'feature',
  dependencies: string[] = [],
  apiPrefixes: string[] = [],
): PluginManifest {
  return {
    name,
    title: name,
    version: '0.0.0',
    description: '',
    layer,
    dependencies,
    apiPrefixes,
    hasClient: false,
    defaultEnabled: true,
  }
}

function definition(
  m: PluginManifest,
  options: { fail?: boolean; onStart?: () => void } = {},
): PluginDefinition {
  const plugin: Plugin = {
    name: m.name,
    apply() {
      options.onStart?.()
      if (options.fail) throw new Error('boom')
    },
  }
  return { manifest: m, plugin }
}

async function makeRuntime(definitions: PluginDefinition[]) {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-runtime-'))
  dirs.push(dir)
  const configFile = join(dir, 'plugins.json')
  const config = loadPluginConfig(configFile, definitions.map((d) => d.manifest))
  const root = new Context()
  const runtime = new PluginRuntime({
    root,
    definitions,
    config,
    configFile,
    env: { dataDir: dir, paths: resolveRuntimePaths({ dataDir: dir }), webDist: null },
  })
  runtimes.push(runtime)
  return { runtime, config, configFile, dir, root }
}

describe('插件清单校验', () => {
  it('基础服务不能依赖功能插件', () => {
    expect(() =>
      validatePluginDefinitions([
        definition(manifest('db', 'base')),
        definition(manifest('demo', 'feature')),
        definition(manifest('bad', 'base', ['demo'])),
      ]),
    ).toThrowError(/bad/)
  })

  it('功能插件不能依赖小功能插件', () => {
    expect(() =>
      validatePluginDefinitions([
        definition(manifest('step', 'small')),
        definition(manifest('bad', 'feature', ['step'])),
      ]),
    ).toThrowError(/bad/)
  })

  it('拒绝不存在的依赖', () => {
    expect(() =>
      validatePluginDefinitions([definition(manifest('a', 'feature', ['missing']))]),
    ).toThrowError(/missing/)
  })

  it('拒绝循环依赖', () => {
    expect(() =>
      validatePluginDefinitions([
        definition(manifest('a', 'feature', ['b'])),
        definition(manifest('b', 'feature', ['a'])),
      ]),
    ).toThrowError(/循环/)
  })

  it('拒绝重叠的接口前缀', () => {
    expect(() =>
      validatePluginDefinitions([
        definition(manifest('a', 'feature', [], ['/api/a'])),
        definition(manifest('b', 'feature', [], ['/api/a/b'])),
      ]),
    ).toThrowError(/接口前缀/)
  })
})

describe('插件运行时', () => {
  it('按依赖顺序启动已启用的插件', async () => {
    const order: string[] = []
    const { runtime } = await makeRuntime([
      definition(manifest('db', 'base'), { onStart: () => order.push('db') }),
      definition(manifest('demo', 'feature', ['db']), { onStart: () => order.push('demo') }),
    ])
    await runtime.start()
    expect(order).toEqual(['db', 'demo'])
    expect(runtime.list().map((p) => [p.name, p.enabled, p.running])).toEqual([
      ['db', true, true],
      ['demo', true, true],
    ])
  })

  it('关闭插件时连带停下依赖它的插件，并写入配置', async () => {
    const { runtime, config } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
      definition(manifest('step', 'small', ['demo'])),
      definition(manifest('other', 'feature')),
    ])
    await runtime.start()
    expect(runtime.dependents('db')).toEqual(['step', 'demo'])

    const summary = await runtime.setEnabled('db', false)
    expect(summary.enabled).toBe(false)
    expect(config.plugins.db).toEqual({ enabled: false })
    expect(config.plugins.demo).toEqual({ enabled: false })
    expect(config.plugins.step).toEqual({ enabled: false })
    expect(config.plugins.other).toEqual({ enabled: true })
    expect(runtime.list().filter((p) => p.running).map((p) => p.name)).toEqual(['other'])
  })

  it('一个插件经多条路径依赖同一个插件时，连带名单里只出现一次，依赖别人的仍排在前面', async () => {
    const events: string[] = []
    const { runtime, root } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('queue', 'base', ['db'])),
      definition(manifest('people', 'base', ['db'])),
      definition(manifest('feature', 'feature', ['db', 'queue', 'people'])),
      definition(manifest('knob', 'small', ['feature'])),
    ])
    root.on('plugin/disable', (name) => events.push(name))
    await runtime.start()
    expect(runtime.dependents('db')).toEqual(['knob', 'feature', 'queue', 'people'])
    expect(runtime.dependents('people')).toEqual(['knob', 'feature'])

    await runtime.setEnabled('db', false)
    expect(events).toEqual(['knob', 'feature', 'queue', 'people', 'db'])
  })

  it('关闭插件前先对每个要停的插件发出 plugin/disable', async () => {
    const events: string[] = []
    const { runtime, root } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
      definition(manifest('step', 'small', ['demo'])),
      definition(manifest('other', 'feature')),
    ])
    root.on('plugin/disable', (name) => events.push(name))
    await runtime.start()

    await runtime.setEnabled('db', false)
    expect(events).toEqual(['step', 'demo', 'db'])
  })

  it('宿主关闭时对每个运行中的插件发出 plugin/disable', async () => {
    const events: string[] = []
    const { runtime, root } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
      definition(manifest('step', 'small', ['demo'])),
    ])
    root.on('plugin/disable', (name) => events.push(name))
    await runtime.start()

    await runtime.close()
    expect(events).toEqual(['step', 'demo', 'db'])
  })

  it('plugin/disable 带上原因：用户关闭是 disable，宿主关闭是 shutdown', async () => {
    const events: string[] = []
    const { runtime, root } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
    ])
    root.on('plugin/disable', (name, reason) => events.push(`${name}:${reason}`))
    await runtime.start()

    await runtime.setEnabled('demo', false)
    expect(events).toEqual(['demo:disable'])
    await runtime.close()
    expect(events).toEqual(['demo:disable', 'db:shutdown'])
  })

  it('能从任意一层子上下文认出它属于哪个插件', async () => {
    let inner: Context | undefined
    const outer: PluginDefinition = {
      manifest: manifest('owner', 'feature'),
      plugin: {
        // 插件对象的名字与清单不同，认的是清单名。
        name: 'something-else',
        apply(ctx: Context) {
          ctx.plugin({
            name: 'nested',
            apply(child: Context) {
              inner = child
            },
          })
        },
      },
    }
    const { runtime, root } = await makeRuntime([outer, definition(manifest('other', 'feature'))])
    await runtime.start()
    expect(inner).toBeDefined()
    expect(runtime.pluginOf(inner!)).toBe('owner')
    expect(runtime.pluginOf(root)).toBeNull()
    await runtime.setEnabled('owner', false)
    expect(runtime.pluginOf(inner!)).toBeNull()
  })

  it('启用插件时依赖没开会返回 409 并列出缺的插件', async () => {
    const { runtime } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
    ])
    await runtime.start()
    await runtime.setEnabled('db', false)

    await expect(runtime.setEnabled('demo', true)).rejects.toMatchObject({
      status: 409,
      code: 'plugin_dependency_disabled',
      details: { plugins: ['db'] },
    })
  })

  it('关闭后能按接口前缀认出属于已关闭插件的请求', async () => {
    const { runtime } = await makeRuntime([
      definition(manifest('demo', 'feature', [], ['/api/demo'])),
      definition(manifest('other', 'feature', [], ['/api/other'])),
    ])
    await runtime.start()
    expect(runtime.disabledPluginForPath('/api/demo/notes')).toBeNull()
    await runtime.setEnabled('demo', false)
    expect(runtime.disabledPluginForPath('/api/demo/notes')).toBe('demo')
    expect(runtime.disabledPluginForPath('/api/demo')).toBe('demo')
    expect(runtime.disabledPluginForPath('/api/other')).toBeNull()
  })

  it('启动失败时关闭该插件，宿主继续运行', async () => {
    const { runtime, config } = await makeRuntime([
      definition(manifest('ok', 'feature')),
      definition(manifest('bad', 'feature'), { fail: true }),
    ])
    await runtime.start()
    expect(config.plugins.bad).toEqual({ enabled: false })
    expect(runtime.list().map((p) => [p.name, p.enabled, p.running])).toEqual([
      ['ok', true, true],
      ['bad', false, false],
    ])
  })

  it('启动时自动关闭依赖未启用的插件', async () => {
    const { runtime, config } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
    ])
    config.plugins.db = { enabled: false }
    await runtime.start()
    expect(config.plugins.demo).toEqual({ enabled: false })
  })

  it('配置写入后重新创建运行时能读回状态', async () => {
    const { runtime, configFile, dir } = await makeRuntime([
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
    ])
    await runtime.start()
    await runtime.setEnabled('demo', false)

    const definitions = [
      definition(manifest('db', 'base')),
      definition(manifest('demo', 'feature', ['db'])),
    ]
    const config = loadPluginConfig(configFile, definitions.map((d) => d.manifest))
    const second = new PluginRuntime({
      root: new Context(),
      definitions,
      config,
      configFile,
      env: { dataDir: dir, paths: resolveRuntimePaths({ dataDir: dir }), webDist: null },
    })
    runtimes.push(second)
    await second.start()
    expect(second.list().map((p) => [p.name, p.enabled, p.running])).toEqual([
      ['db', true, true],
      ['demo', false, false],
    ])
  })

  it('启用不存在的插件返回 404', async () => {
    const { runtime } = await makeRuntime([definition(manifest('a'))])
    await runtime.start()
    await expect(runtime.setEnabled('nope', true)).rejects.toBeInstanceOf(AppError)
    await expect(runtime.setEnabled('nope', true)).rejects.toMatchObject({
      status: 404,
      code: 'plugin_not_found',
    })
  })

  it('插件拿到配置文件里自己的那份设置；开关插件后设置还在', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cyrano-runtime-'))
    dirs.push(dir)
    const configFile = join(dir, 'plugins.json')
    await writeFile(
      configFile,
      JSON.stringify({ version: 1, plugins: { db: { enabled: true, settings: { keep: 3 } } } }),
      'utf8',
    )
    const received: unknown[] = []
    const definitions: PluginDefinition[] = [
      {
        manifest: manifest('db', 'base'),
        plugin: { name: 'db', apply(_ctx: Context, config: unknown) { received.push(config) } },
        config: (_env, settings) => ({ settings }),
      },
      {
        manifest: manifest('demo', 'feature', ['db']),
        plugin: { name: 'demo', apply(_ctx: Context, config: unknown) { received.push(config) } },
        config: (_env, settings) => ({ settings }),
      },
    ]
    const config = loadPluginConfig(configFile, definitions.map((d) => d.manifest))
    const runtime = new PluginRuntime({
      root: new Context(),
      definitions,
      config,
      configFile,
      env: { dataDir: dir, paths: resolveRuntimePaths({ dataDir: dir }), webDist: null },
    })
    runtimes.push(runtime)
    await runtime.start()
    expect(received).toEqual([{ settings: { keep: 3 } }, { settings: {} }])

    await runtime.setEnabled('db', false)
    await runtime.setEnabled('db', true)
    const saved = JSON.parse(await readFile(configFile, 'utf8'))
    expect(saved.plugins.db).toEqual({ enabled: true, settings: { keep: 3 } })
    expect(received.at(-1)).toEqual({ settings: { keep: 3 } })
  })
})
