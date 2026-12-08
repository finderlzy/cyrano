// 环境检测的状态：只有 compute 一步，就绪与否由检测函数说了算。
// 检测不并发：进行中又来了请求，就等这次结束后再补测一次，最后的状态以最后一次为准。
import { ErrorCodes, type EnvironmentStatus, type ErrorBody } from '@cyrano/shared'

const VERSION = 'compute'
const TITLE = '计算容器连接'

export class EnvironmentChecker {
  private result: ErrorBody | null | undefined
  private running: Promise<void> | null = null
  private again = false

  constructor(private readonly probe: () => Promise<ErrorBody | null>) {}

  isReady(): boolean {
    return this.result === null
  }

  status(): EnvironmentStatus {
    const step =
      this.result === undefined
        ? { id: 'compute', title: TITLE, status: this.running ? ('running' as const) : ('pending' as const) }
        : this.result === null
          ? { id: 'compute', title: TITLE, status: 'done' as const }
          : { id: 'compute', title: TITLE, status: 'failed' as const, error: this.result }
    return {
      status: this.isReady() ? 'ready' : 'not_ready',
      version: VERSION,
      steps: [step],
      computeUrl: null,
      gpu: null,
      environments: {
        cleaning: { available: false, reason: '尚未读取计算端状态' },
        gsv: { available: false, reason: '尚未读取计算端状态' },
        rvc: { available: false, reason: '尚未读取计算端状态' },
      },
      gsv: { status: 'stopped', model: null },
    }
  }

  async check(): Promise<EnvironmentStatus> {
    if (this.running) this.again = true
    else this.running = this.loop()
    await this.running
    return this.status()
  }

  async ensureChecked(): Promise<EnvironmentStatus> {
    if (this.result === undefined || this.running) return this.check()
    return this.status()
  }

  private async loop(): Promise<void> {
    try {
      do {
        this.again = false
        this.result = await this.ask()
      } while (this.again)
    } finally {
      this.running = null
    }
  }

  private async ask(): Promise<ErrorBody | null> {
    try {
      return await this.probe()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { code: ErrorCodes.environmentNotReady, message: `检测环境时出错：${reason}`, details: {} }
    }
  }
}
