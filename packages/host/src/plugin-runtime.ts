// 插件运行时：决定插件什么时候装、什么时候卸。整个骨架的核心。
// 本质是守住一条规则：一个插件开着，它的依赖就必须都开着。
import { FiberState, type Context, type Fiber, type Plugin } from 'cordis'
import type { PluginLayer, PluginManifest, PluginSummary } from '@cyrano/shared'
import { ErrorCodes } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { RuntimePaths } from './paths'
import {
  savePluginConfig,
  type PluginConfigFile,
} from './plugin-config'

/** 宿主交给插件的环境信息。 */
export interface HostEnv {
  dataDir: string
  /** 运行目录的整体布局，需要路径的插件从这里取。 */
  paths: RuntimePaths
  webDist: string | null
  /**
   * 插件把自己的某项设置写进插件配置文件（plugins.json）；值为 null 就删掉那一项。
   * 宿主装好配置后才有，所以是可选的。
   */
  saveSettings?: (plugin: string, key: string, value: string | null) => void
}

/** 一个插件的完整定义：清单、代码、配置怎么算。 */
export interface PluginDefinition {
  manifest: PluginManifest
  plugin: Plugin
  /** settings 是配置文件里这个插件的设置，没写就是空对象。 */
  config?: (env: HostEnv, settings: Record<string, unknown>) => unknown
}

export interface PluginRuntimeOptions {
  root: Context
  definitions: PluginDefinition[]
  config: PluginConfigFile
  configFile: string
  env: HostEnv
}

// 每一层允许依赖谁：只能依赖同层或更底层。
const allowedDependencyLayers: Record<PluginLayer, PluginLayer[]> = {
  base: ['base'],
  feature: ['base', 'feature'],
  small: ['base', 'feature', 'small'],
}

// 去掉末尾的斜杠，让 /api/demo 和 /api/demo/ 算同一个前缀。
function normalizePrefix(prefix: string): string {
  return prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
}

// 两个前缀相同，或一个包含另一个，都算重叠。
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

// 接口路径是否落在清单声明的前缀之下。
// 插件关闭后，宿主靠前缀认出地址归哪个插件，所以实际登记的接口必须与声明一致。
function pathInsidePrefixes(path: string, prefixes: string[]): boolean {
  return prefixes.some((raw) => {
    const prefix = normalizePrefix(raw)
    return path === prefix || path.startsWith(`${prefix}/`)
  })
}

// 启动前的一次性检查。有问题直接拒绝启动，不带病运行。
// 这些错误都是写插件时犯的，越早暴露越好。
export function validatePluginDefinitions(definitions: PluginDefinition[]): void {
  // 一、名字不能重复。
  const byName = new Map<string, PluginDefinition>()
  for (const definition of definitions) {
    const { name } = definition.manifest
    if (!name) throw new Error('插件清单缺少 name')
    if (byName.has(name)) throw new Error(`插件名重复：${name}`)
    byName.set(name, definition)
  }

  for (const definition of definitions) {
    // 二、依赖必须存在，且不能依赖比自己更上层的插件；接口前缀必须在 /api 下。
    const { manifest } = definition
    for (const dependency of manifest.dependencies) {
      const target = byName.get(dependency)
      if (!target) {
        throw new Error(`插件 ${manifest.name} 依赖的插件不存在：${dependency}`)
      }
      if (!allowedDependencyLayers[manifest.layer].includes(target.manifest.layer)) {
        throw new Error(
          `插件 ${manifest.name}（${manifest.layer}）不能依赖 ${dependency}（${target.manifest.layer}）`,
        )
      }
    }
    for (const prefix of manifest.apiPrefixes) {
      if (!prefix.startsWith('/api')) {
        throw new Error(`插件 ${manifest.name} 的接口前缀必须以 /api 开头：${prefix}`)
      }
    }
  }

  // 三、依赖不能成环。顺着依赖一路走，走回正在走的节点就是环。
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (name: string, path: string[]) => {
    if (visiting.has(name)) {
      throw new Error(`插件依赖出现循环：${[...path, name].join(' -> ')}`)
    }
    if (visited.has(name)) return
    visiting.add(name)
    const definition = byName.get(name)!
    for (const dependency of definition.manifest.dependencies) {
      visit(dependency, [...path, name])
    }
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of byName.keys()) visit(name, [])

  // 四、接口前缀不能重叠。
  // 原因：插件关闭后要靠前缀判断“这个地址归谁”，重叠就判断不了。
  const prefixes: Array<{ name: string; prefix: string }> = []
  for (const definition of definitions) {
    for (const raw of definition.manifest.apiPrefixes) {
      const prefix = normalizePrefix(raw)
      for (const existing of prefixes) {
        if (overlaps(prefix, existing.prefix)) {
          throw new Error(
            `插件 ${definition.manifest.name} 与 ${existing.name} 的接口前缀重叠：${prefix} / ${existing.prefix}`,
          )
        }
      }
      prefixes.push({ name: definition.manifest.name, prefix })
    }
  }
}

export class PluginRuntime {
  private readonly root: Context
  private readonly definitions: PluginDefinition[]
  private readonly byName: Map<string, PluginDefinition>
  private readonly config: PluginConfigFile
  private readonly configFile: string
  private readonly env: HostEnv
  // 正在运行的插件。有记录就是装着的，卸载时靠它撤销。
  private readonly fibers = new Map<string, Fiber>()
  // 启动失败的原因。目前只记不用，还没展示给用户。
  private readonly errors = new Map<string, string>()

  constructor(options: PluginRuntimeOptions) {
    this.root = options.root
    this.definitions = options.definitions
    this.byName = new Map(options.definitions.map((d) => [d.manifest.name, d]))
    this.config = options.config
    this.configFile = options.configFile
    this.env = options.env
    validatePluginDefinitions(options.definitions)
  }

  // 启动：按依赖顺序装上所有开着的插件。
  // 某个插件装不上就把它改成关闭，不拖累其他插件。
  // 前后各整理一次配置，把失去依赖的插件也改成关闭。
  async start(): Promise<void> {
    this.normalizeConfig()
    for (const definition of this.topologicalOrder().filter((d) => this.isEnabled(d.manifest.name))) {
      if (this.isEnabled(definition.manifest.name) && !this.fibers.has(definition.manifest.name)) {
        try {
          await this.mount(definition.manifest.name)
        } catch (error) {
          this.errors.set(definition.manifest.name, String(error))
          this.setFlag(definition.manifest.name, false)
        }
      }
    }
    this.normalizeConfig()
    this.save()
  }

  // 关闭：按依赖倒序卸载，先卸依赖别人的，再卸被依赖的。
  async close(): Promise<void> {
    for (const definition of [...this.topologicalOrder()].reverse()) {
      const fiber = this.fibers.get(definition.manifest.name)
      if (!fiber) continue
      this.fibers.delete(definition.manifest.name)
      this.root.emit('plugin/disable', definition.manifest.name, 'shutdown')
      try {
        await fiber.dispose()
      } catch {
        // 关闭阶段的错误不影响其余插件退出
      }
    }
  }

  /** 所有插件的当前状态，包括关着的。 */
  list(): PluginSummary[] {
    return this.definitions.map((definition) => {
      const { manifest } = definition
      const fiber = this.fibers.get(manifest.name)
      return {
        name: manifest.name,
        title: manifest.title,
        version: manifest.version,
        description: manifest.description,
        layer: manifest.layer,
        enabled: this.isEnabled(manifest.name),
        running: fiber?.state === FiberState.ACTIVE,
        dependencies: [...manifest.dependencies],
      }
    })
  }

  isEnabled(name: string): boolean {
    return this.config.plugins[name]?.enabled === true
  }

  // 一个上下文属于哪个插件：顺着父级往上找，找到某个正在运行的插件为止。
  // 认的是清单名，不是插件对象自己起的名字。
  pluginOf(ctx: Context): string | null {
    // 按编号比较：同一个插件的 Fiber 和上下文，在不同地方取到的可能是不同的包装对象。
    let fiber: Fiber | undefined = ctx.fiber
    while (fiber && fiber.uid !== null) {
      for (const [name, mounted] of this.fibers) if (mounted.uid === fiber.uid) return name
      const parent: Fiber | undefined = fiber.parent?.fiber
      if (!parent || parent.uid === fiber.uid) break
      fiber = parent
    }
    return null
  }

  // 找出所有直接或间接依赖它、且开着的插件。
  // 结果里离得最远的排在前面，照这个顺序卸载，不会出现依赖先没了的情况。
  // 一个插件可能经几条路径依赖它，只记一次：先把依赖它的都排好，再排它自己。
  dependents(name: string): string[] {
    const result: string[] = []
    const seen = new Set<string>()
    const visit = (current: string) => {
      for (const definition of this.definitions) {
        const candidate = definition.manifest.name
        if (seen.has(candidate) || !this.isEnabled(candidate)) continue
        if (!definition.manifest.dependencies.includes(current)) continue
        seen.add(candidate)
        visit(candidate)
        result.push(candidate)
      }
    }
    visit(name)
    return result
  }

  // 这个地址是否归某个关着的插件。多个前缀都匹配时取最长的，也就是最具体的那个。
  disabledPluginForPath(path: string): string | null {
    let matched: string | null = null
    let matchedLength = -1
    for (const definition of this.definitions) {
      const { manifest } = definition
      if (this.isEnabled(manifest.name)) continue
      for (const raw of manifest.apiPrefixes) {
        const prefix = normalizePrefix(raw)
        if ((path === prefix || path.startsWith(`${prefix}/`)) && prefix.length > matchedLength) {
          matched = manifest.name
          matchedLength = prefix.length
        }
      }
    }
    return matched
  }

  /** 前端该加载的插件：开着，且有前端部分。 */
  enabledClientPlugins(): string[] {
    return this.definitions
      .filter((d) => d.manifest.hasClient && this.isEnabled(d.manifest.name))
      .map((d) => d.manifest.name)
  }

  // 开关一个插件。运行期间改变开关状态的唯一入口。
  // 开和关不对称：
  // 开，依赖没开就拒绝，不替用户做主；
  // 关，把依赖它的一并关掉，因为它们已经没法工作。
  async setEnabled(name: string, enabled: boolean): Promise<PluginSummary> {
    const definition = this.byName.get(name)
    if (!definition) {
      throw AppError.notFound(`插件 ${name} 不存在`, ErrorCodes.pluginNotFound)
    }

    if (enabled) {
      if (!this.isEnabled(name)) {
        const missing = definition.manifest.dependencies.filter((dep) => !this.isEnabled(dep))
        if (missing.length) {
          throw AppError.conflict(
            `插件 ${name} 依赖的插件未启用：${missing.join('、')}`,
            ErrorCodes.pluginDependencyDisabled,
            { plugins: missing },
          )
        }
        try {
          await this.mount(name)
        } catch (error) {
          throw new AppError(
            500,
            ErrorCodes.pluginStartFailed,
            `插件 ${name} 启动失败`,
            { plugin: name, reason: String(error) },
          )
        }
        // 装上了才记为开启。装不上时配置不变。
        this.setFlag(name, true)
        this.errors.delete(name)
        this.save()
      } else if (!this.fibers.has(name)) {
        // 配置上开着但实际没在跑：补装一次。
        await this.mount(name)
      }
    } else if (this.isEnabled(name)) {
      // 三步分开做：先通知所有要关的插件收尾，再逐个卸载，最后才改配置。
      const cascade = [...this.dependents(name), name]
      for (const target of cascade) this.root.emit('plugin/disable', target, 'disable')
      for (const target of cascade) await this.unmount(target)
      for (const target of cascade) this.setFlag(target, false)
      this.save()
    }

    return this.summary(name)
  }

  private summary(name: string): PluginSummary {
    return this.list().find((plugin) => plugin.name === name)!
  }

  // 装载。失败时把半成品清掉，不留下装了一半的插件。
  private async mount(name: string): Promise<void> {
    const definition = this.byName.get(name)!
    const config = definition.config?.(this.env, this.config.plugins[name]?.settings ?? {})
    // 装载后多出来的接口就是这个插件登记的，逐个核对是否在清单声明的前缀内。
    // 没有网络服务时（只测运行时）没有接口可查，跳过。
    const server = this.root.get('server')
    const existing = server ? new Set(server.httpRoutes) : undefined

    const fiber = this.root.plugin(definition.plugin, config as never)
    try {
      await fiber
      for (const route of server && existing ? server.httpRoutes : []) {
        if (existing!.has(route)) continue
        if (
          typeof route.path !== 'string' ||
          !pathInsidePrefixes(route.path, definition.manifest.apiPrefixes)
        ) {
          const path = typeof route.path === 'string' ? route.path : String(route.path)
          const declared = definition.manifest.apiPrefixes.join('、') || '无'
          throw new Error(
            `插件 ${name} 登记的接口 ${path} 不在清单声明的接口前缀内：${declared}`,
          )
        }
      }
    } catch (error) {
      await fiber.dispose().catch(() => undefined)
      throw error
    }
    this.fibers.set(name, fiber)
  }

  // 卸载。插件登记过的接口、连接等，由上下文在销毁时自动撤销，这里不用逐项清理。
  private async unmount(name: string): Promise<void> {
    const fiber = this.fibers.get(name)
    if (!fiber) return
    this.fibers.delete(name)
    await fiber.dispose()
  }

  // 把配置修到自洽：依赖没开的插件一律改成关闭。
  // 要反复扫到一轮没有改动为止，因为关掉一个可能让另一个也失去依赖。
  private normalizeConfig(): void {
    let changed = false
    let dirty = true
    while (dirty) {
      dirty = false
      for (const definition of this.definitions) {
        const name = definition.manifest.name
        if (!this.isEnabled(name)) continue
        const missing = definition.manifest.dependencies.filter((dep) => !this.isEnabled(dep))
        if (!missing.length) continue
        this.setFlag(name, false)
        changed = true
        dirty = true
      }
    }
    if (changed) this.save()
  }

  // 只改开关，用户写的设置保留。
  private setFlag(name: string, enabled: boolean): void {
    this.config.plugins[name] = { ...this.config.plugins[name], enabled }
  }

  private save(): void {
    savePluginConfig(this.configFile, this.config)
  }

  // 排出装载顺序：被依赖的在前，依赖别人的在后。
  private topologicalOrder(): PluginDefinition[] {
    const result: PluginDefinition[] = []
    const visited = new Set<string>()
    const visit = (definition: PluginDefinition) => {
      const name = definition.manifest.name
      if (visited.has(name)) return
      visited.add(name)
      for (const dependency of definition.manifest.dependencies) {
        const target = this.byName.get(dependency)
        if (target) visit(target)
      }
      result.push(definition)
    }
    for (const definition of this.definitions) visit(definition)
    return result
  }
}
