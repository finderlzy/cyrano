// 计算端插件的后端：把客户端挂成 ctx.compute 服务，定时问一次计算容器的情况，有变化就发 compute/status 事件。
// 没有面向浏览器的接口（设置页的接口在环境插件里）。
//
// 地址怎么定：设置页保存的最优先，其次是部署时给的（环境变量或代码），最后是本机默认。
// 地址后面可以接 #口令，口令只留在客户端里，不出现在状态、日志和错误信息里。
// 保存的地址随时可以换，换了马上生效，不用重启。
import { Service, type Context } from 'cordis'
import type {
  ComputeAddress,
  ComputeService,
  ComputeServiceRequest,
  ComputeStatus,
  ComputeWorkspace,
} from '@cyrano/shared'
import { ErrorCodes } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { ComputeClient, parseComputeAddress } from './client'
import { ResourceRegistry } from './resources'

export const DEFAULT_COMPUTE_URL = 'http://127.0.0.1:3300'

export interface ComputePluginConfig {
  /** 部署时给的计算容器地址（可带 #口令）；设置页保存的优先于它。 */
  url?: string
  /** 设置页保存的地址（可带 #口令）。 */
  saved?: string
  /** 把设置页保存的地址写下来；null 表示清掉。由宿主给，写进数据目录。 */
  persist?: (saved: string | null) => void
  /** 多久问一次计算容器的情况，默认五秒。 */
  pollMs?: number
}

class ComputeServiceImpl extends Service implements ComputeService {
  private client: ComputeClient
  private saved: string | null
  /** 租约放在这里而不是客户端里：换计算端地址、客户端重建时不丢。 */
  readonly resources: ResourceRegistry

  constructor(
    ctx: Context,
    private readonly options: {
      configured: string | undefined
      saved: string | undefined
      persist?: (saved: string | null) => void
      /** 换了地址后问一次新地址并通知。 */
      poll: () => Promise<ComputeStatus>
    },
  ) {
    super(ctx, 'compute')
    this.saved = options.saved || null
    // 对账和清理总是问当前的客户端；工作区在已经换掉的旧地址上的，由客户端自己认出来不动。
    this.resources = new ResourceRegistry({
      probe: {
        services: () => this.client.probe().services(),
        stopService: (name) => this.client.stopService(name),
        workspaces: () => this.client.probe().workspaces(),
        deleteWorkspace: (id, data) => this.client.probe().deleteWorkspace(id, data),
      },
      info: (message) => ctx.logger('compute').info(message),
      warn: (message, error) => ctx.logger('compute').warn(message, error),
    })
    this.client = this.build()
  }

  /** 按优先级建客户端。 */
  private build(): ComputeClient {
    return new ComputeClient({ url: this.saved || this.options.configured || DEFAULT_COMPUTE_URL, resources: this.resources })
  }

  status() {
    return this.client.status()
  }
  address(): ComputeAddress {
    const raw = this.saved || this.options.configured || DEFAULT_COMPUTE_URL
    return {
      url: this.client.url,
      hasToken: parseComputeAddress(raw).token !== null,
      source: this.saved ? 'saved' : this.options.configured ? 'configured' : 'default',
    }
  }
  async setAddress(raw: string) {
    const text = raw.trim()
    if (text && !/^https?:\/\/[^/\s#]+/i.test(text)) {
      throw AppError.badRequest('计算端地址要以 http:// 或 https:// 开头', ErrorCodes.invalidRequest)
    }
    this.options.persist?.(text || null)
    this.saved = text || null
    this.client = this.build()
    return this.options.poll()
  }
  refresh() {
    return this.client.refresh()
  }
  waitGpuChecked(options?: { timeoutMs?: number; signal?: AbortSignal }) {
    return this.client.waitGpuChecked(options)
  }
  available(environment: string) {
    return this.client.available(environment)
  }
  concurrency() {
    return this.client.concurrency()
  }
  withWorkspace<T>(fn: (workspace: ComputeWorkspace) => Promise<T>) {
    return this.client.withWorkspace(fn)
  }
  models() {
    return this.client.models()
  }
  ensureModels(refs: string[], options?: { onLine?: (line: string) => void; signal?: AbortSignal }) {
    return this.client.ensureModels(refs, options)
  }
  cache(file: string) {
    return this.client.cache(file)
  }
  ensureService(request: ComputeServiceRequest) {
    return this.client.ensureService(request)
  }
  stopService(name: string) {
    return this.client.stopService(name)
  }
}

export const plugin = {
  name: 'compute',
  async apply(ctx: Context, config: ComputePluginConfig = {}): Promise<void> {
    let service: ComputeServiceImpl
    let last = ''
    const poll = async (): Promise<ComputeStatus> => {
      const status = await service.refresh()
      const text = JSON.stringify(status)
      if (text !== last) {
        last = text
        ctx.emit('compute/status', status)
      }
      return status
    }
    service = new ComputeServiceImpl(ctx, { configured: config.url, saved: config.saved, persist: config.persist, poll })
    await poll()

    const timer = setInterval(() => void poll(), config.pollMs ?? 5000)
    timer.unref()
    ctx.effect(() => () => clearInterval(timer), 'compute.poll')

    // 任务一结束，它名下还没放开的租约一并放开（正常情况下持有者已在 finally 里放开了）。
    ctx.on('task/settled', (task) => void service.resources.releaseHeldBy(task.id))
    ctx.effect(() => () => service.resources.dispose(), 'compute.resources')
  },
}
