// 宿主提供的全局请求门禁。
// 插件登记规则，宿主在路由之前统一执行；登记挂在插件名下，插件关闭时自动撤销。
import { Service, type Context } from 'cordis'
import type {
  ErrorBody,
  GateGuard,
  GateRequest,
  RequestGateService,
} from '@cyrano/shared'

export class RequestGateServiceImpl extends Service implements RequestGateService {
  private readonly guards = new Set<GateGuard>()
  private readonly exemptions = new Set<(request: GateRequest) => boolean>()

  constructor(ctx: Context) {
    super(ctx, 'requestGate')
  }

  // this.ctx 是调用方插件的上下文，所以撤销动作归调用方。
  register(guard: GateGuard): void {
    this.ctx.effect(() => {
      this.guards.add(guard)
      return () => {
        this.guards.delete(guard)
      }
    }, 'requestGate.register')
  }

  exempt(match: (request: GateRequest) => boolean): void {
    this.ctx.effect(() => {
      this.exemptions.add(match)
      return () => {
        this.exemptions.delete(match)
      }
    }, 'requestGate.exempt')
  }

  async check(request: GateRequest): Promise<ErrorBody | null> {
    for (const match of this.exemptions) if (match(request)) return null
    for (const guard of this.guards) {
      const error = await guard(request)
      if (error) return error
    }
    return null
  }
}
