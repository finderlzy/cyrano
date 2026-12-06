// 配音页上的两个扩展位置：台词来源的导入界面，和声音来源的默认声音、单句声音、合成按钮。
// 登记挂在调用方名下，来源插件卸载时界面自动撤下。
import { Service, type Context } from 'cordis'
import type {
  DubbingLineSourceArea,
  DubbingLineSourceClient,
  DubbingVoiceSourceArea,
  DubbingVoiceSourceClient,
} from '@cyrano/client-util'

class Slot<T> {
  private readonly items = new Map<string, T>()
  private readonly listeners = new Set<() => void>()

  set(key: string, value: T): () => void {
    this.items.set(key, value)
    this.notify()
    return () => {
      // 同一个编号被别人重新登记过，就不要误删别人的。
      if (this.items.get(key) !== value) return
      this.items.delete(key)
      this.notify()
    }
  }
  get(key: string): T | undefined {
    return this.items.get(key)
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}

export class DubbingLineSourceService extends Service implements DubbingLineSourceArea {
  private readonly slot = new Slot<DubbingLineSourceClient>()

  constructor(ctx: Context) {
    super(ctx, 'dubbingLineSources')
  }

  add(sourceId: string, client: DubbingLineSourceClient): void {
    const slot = this.slot
    this.ctx.effect(() => slot.set(sourceId, client), `dubbingLineSources.add(${sourceId})`)
  }
  get(sourceId: string) {
    return this.slot.get(sourceId)
  }
  subscribe(listener: () => void) {
    return this.slot.subscribe(listener)
  }
}

export class DubbingVoiceSourceService extends Service implements DubbingVoiceSourceArea {
  private readonly slot = new Slot<DubbingVoiceSourceClient>()

  constructor(ctx: Context) {
    super(ctx, 'dubbingVoiceSources')
  }

  add(sourceId: string, client: DubbingVoiceSourceClient): void {
    const slot = this.slot
    this.ctx.effect(() => slot.set(sourceId, client), `dubbingVoiceSources.add(${sourceId})`)
  }
  get(sourceId: string) {
    return this.slot.get(sourceId)
  }
  subscribe(listener: () => void) {
    return this.slot.subscribe(listener)
  }
}
