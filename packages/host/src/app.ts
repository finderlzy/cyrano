// 宿主的装配：把网络服务、中间件、插件、静态文件拼成一个能跑的后端。
// 宿主自己不含业务，业务全在插件里。
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from 'cordis'
import Server, { type Request } from '@cordisjs/plugin-server'
import { ErrorCodes, type PluginSummary } from '@cyrano/shared'
import { AppError, json } from '@cyrano/server-util'
import { builtinPlugins } from './builtins'
import { loadPluginConfig, savePluginConfig } from './plugin-config'
import { resolveRuntimePaths, type RuntimePaths } from './paths'
import { RequestGateServiceImpl } from './request-gate'
import {
  PluginRuntime,
  type HostEnv,
  type PluginDefinition,
} from './plugin-runtime'

// 仓库根目录，从本文件位置往上推三级。
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

/** 启动参数。全部可选，主要给测试用：换数据目录、换插件名单、关日志。 */
export interface HostOptions {
  rootDir?: string
  dataDir?: string
  workDir?: string
  host?: string
  port?: number
  webDist?: string | null
  definitions?: PluginDefinition[]
  quiet?: boolean
}

export interface Host {
  ctx: Context
  runtime: PluginRuntime
  paths: RuntimePaths
  port: number
  url: string
  close(): Promise<void>
}

// 把插件运行时包成一个服务，其他插件才能通过 ctx.pluginHost 用到它。
// 只转发，不加逻辑。
class PluginHostServiceImpl extends Service {
  private readonly runtime: PluginRuntime

  constructor(ctx: Context, config: { runtime: PluginRuntime }) {
    super(ctx, 'pluginHost')
    this.runtime = config.runtime
  }

  list(): PluginSummary[] {
    return this.runtime.list()
  }

  dependents(name: string): string[] {
    return this.runtime.dependents(name)
  }

  isEnabled(name: string): boolean {
    return this.runtime.isEnabled(name)
  }

  setEnabled(name: string, enabled: boolean): Promise<PluginSummary> {
    return this.runtime.setEnabled(name, enabled)
  }

  pluginOf(ctx: Context): string | null {
    return this.runtime.pluginOf(ctx)
  }
}

// 前端打包过才托管静态文件。没打包（开发时）就只提供接口。
// 服务器容器用 CYRANO_WEB_DIST 指到构建好的页面，没指定就用仓库里的构建输出。
function defaultWebDist(): string | null {
  const override = process.env.CYRANO_WEB_DIST
  const dir = override ? resolve(override) : join(repoRoot, 'apps/web/dist')
  return existsSync(join(dir, 'index.html')) ? dir : null
}

// 是否有已登记的接口接得住这个请求。
function hasRoute(ctx: Context, req: Request): boolean {
  const method = req.method.toLowerCase()
  for (const route of ctx.server.httpRoutes) {
    if (route.method !== 'all' && route.method !== method) continue
    if (route.check(req)) return true
  }
  return false
}

function mimeOf(file: string): string {
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8',
  }
  return types[extname(file)] ?? 'application/octet-stream'
}

// 启动顺序：目录 → 配置 → 上下文 → 网络服务 → 中间件 → 插件 → 静态文件。
// 中间件必须在插件之前挂上，才能兜住所有插件接口的错误。
export async function createHost(options: HostOptions = {}): Promise<Host> {
  const paths = resolveRuntimePaths({
    rootDir: options.rootDir ?? process.env.CYRANO_ROOT_DIR ?? repoRoot,
    dataDir: options.dataDir ?? process.env.CYRANO_DATA_DIR,
    workDir: options.workDir ?? process.env.CYRANO_WORK_DIR,
  })
  const env: HostEnv = {
    dataDir: paths.data,
    paths,
    webDist:
      options.webDist === undefined
        ? defaultWebDist()
        : options.webDist === null
          ? null
          : resolve(options.webDist),
  }
  mkdirSync(env.dataDir, { recursive: true })

  const definitions = options.definitions ?? builtinPlugins
  const configFile = join(env.dataDir, 'plugins.json')
  const config = loadPluginConfig(
    configFile,
    definitions.map((definition) => definition.manifest),
  )

  // 插件在页面上改的设置写回配置文件；开关和用户手写的其他设置原样保留。
  env.saveSettings = (plugin, key, value) => {
    const entry = config.plugins[plugin]
    if (!entry) return
    const settings = { ...entry.settings }
    if (value === null) delete settings[key]
    else settings[key] = value
    config.plugins[plugin] = { ...entry, settings }
    savePluginConfig(configFile, config)
  }

  const ctx = new Context()
  if (options.quiet) ctx.intercept('logger', { level: 0 })

  // 端口固定，被占用就启动失败，不自动换。前端和测试都按固定地址找后端。
  const listenHost = options.host ?? process.env.CYRANO_HOST ?? '127.0.0.1'
  const listenPort = options.port ?? Number(process.env.CYRANO_PORT ?? 3000)
  await ctx.plugin(Server, { host: listenHost, port: listenPort, maxPort: listenPort })
  // 请求门禁要先于插件存在，插件才能往里登记规则。
  await ctx.plugin(RequestGateServiceImpl)

  // 统一的收尾中间件，做三件事：
  // 一、执行插件登记的全局门禁，例如环境没就绪时拦下会改数据的请求。
  // 二、接口没找到时，区分“根本没有”和“所属插件被关了”，后者返回 409。
  // 三、接住插件抛出的错误，转成统一的错误形状。
  // runtime 先声明后赋值，因为中间件要比插件运行时先挂上。
  let runtime: PluginRuntime | undefined
  ctx.server.use(async (req, res, next) => {
    try {
      // 只对确实有接口接住的请求执行门禁，不存在的接口照常返回 404。
      if (req.path.startsWith('/api') && hasRoute(ctx, req)) {
        const blocked = await ctx.requestGate.check({ method: req.method, path: req.path })
        if (blocked) {
          res.status = 409
          res.json(blocked)
          return
        }
      }
      const result = await next()
      if (
        req.path.startsWith('/api') &&
        (res.status === 404 || res.status === 405) &&
        !res.headers.has('content-type')
      ) {
        const disabled = runtime?.disabledPluginForPath(req.path)
        if (disabled) {
          res.status = 409
          res.json({
            code: ErrorCodes.pluginDisabled,
            message: `插件 ${disabled} 已关闭`,
            details: { plugin: disabled },
          })
        } else {
          res.status = 404
          res.json({
            code: ErrorCodes.notFound,
            message: '接口不存在',
            details: {},
          })
        }
      }
      return result
    } catch (error) {
      // 响应已经开始发送就没法再改，只能记下来。
      if (res.claimed) {
        console.error(error)
        return
      }
      // 业务错误原样返回；其余一律算后端自己的问题，不把内部细节漏给前端。
      if (error instanceof AppError) {
        res.status = error.status
        res.json(error.toBody())
        return
      }
      console.error(error)
      res.status = 500
      res.json({
        code: ErrorCodes.internalError,
        message: '后端自身出错',
        details: {},
      })
    }
  })

  runtime = new PluginRuntime({
    root: ctx,
    definitions,
    config,
    configFile,
    env,
  })
  await ctx.plugin(PluginHostServiceImpl, { runtime })
  await runtime.start()

  // 前端启动时和每次开关后都读这里，得知该加载哪些插件页面。不允许缓存。
  ctx.server.get('/api/bootstrap', async (_req, res) => {
    res.headers.set('cache-control', 'no-store')
    json(res, 200, { plugins: runtime!.enabledClientPlugins() })
  })

  // 托管前端文件：有对应文件就返回文件，否则一律返回首页。
  // 原因：页面路径由前端自己解析，刷新 /plugins 这类地址时后端要交出首页。
  if (env.webDist && existsSync(join(env.webDist, 'index.html'))) {
    const webDist = env.webDist
    ctx.server.get(/.*/, async (req, res, next) => {
      if (req.path.startsWith('/api/')) return next()
      const pathname = decodeURIComponent(req.path)
      const file = resolve(webDist, `.${pathname}`)
      // 防止用 ../ 读到前端目录之外的文件。
      if (file !== webDist && !file.startsWith(`${webDist}${sep}`)) return next()
      if (existsSync(file) && statSync(file).isFile()) {
        res.headers.set('content-type', mimeOf(file))
        res.status = 200
        res.bytes(readFileSync(file))
        return
      }
      res.headers.set('content-type', 'text/html; charset=utf-8')
      res.headers.set('cache-control', 'no-cache')
      res.status = 200
      res.bytes(readFileSync(join(webDist, 'index.html')))
    })
  }

  return {
    ctx,
    runtime,
    paths,
    port: ctx.server.port,
    url: `http://${listenHost}:${ctx.server.port}`,
    // 先按依赖倒序关插件，再销毁整个上下文。
    async close() {
      await runtime!.close()
      await ctx.fiber.dispose()
    },
  }
}
