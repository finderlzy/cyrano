// 计算端插件的后端：把客户端挂成 ctx.compute 服务，定时问一次计算容器的情况，有变化就发 compute/status 事件。
// 没有面向浏览器的接口。设置里的 url 是计算容器的地址。
import { Service, type Context } from 'cordis'
import type {
  ComputeService,
  ComputeServiceRequest,
  ComputeStatus,
  ComputeWorkspace,
} from '@cyrano/shared'
import { ComputeClient } from './client'

export const DEFAULT_COMPUTE_URL = 'http://127.0.0.1:3300'

export interface ComputePluginConfig {
  /** 计算容器的地址。 */
  url?: string
  /** 多久问一次计算容器的情况，默认五秒。 */
  pollMs?: number
}

class ComputeServiceImpl extends Service implements ComputeService {
  constructor(
    ctx: Context,
    private readonly client: ComputeClient,
  ) {
    super(ctx, 'compute')
  }

  status() {
    return this.client.status()
  }
  refresh() {
    return this.client.refresh()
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
    const client = new ComputeClient({ url: config.url || DEFAULT_COMPUTE_URL })
    let last = ''
    const poll = async (): Promise<ComputeStatus> => {
      const status = await client.refresh()
      const text = JSON.stringify(status)
      if (text !== last) {
        last = text
        ctx.emit('compute/status', status)
      }
      return status
    }
    await poll()
    new ComputeServiceImpl(ctx, client)

    const timer = setInterval(() => void poll(), config.pollMs ?? 5000)
    timer.unref()
    ctx.effect(() => () => clearInterval(timer), 'compute.poll')
  },
}
