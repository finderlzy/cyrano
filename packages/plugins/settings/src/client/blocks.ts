// 设置页上的位置：别的插件的客户端部分往这里放一块，设置页按顺序排开。
// 登记挂在调用方名下，调用方卸载时那一块随之撤下。
import { Service, type Context } from 'cordis'
import type { SettingsBlock, SettingsBlocks } from '@cyrano/client-util'

export class SettingsBlockService extends Service implements SettingsBlocks {
  private readonly blocks = new Map<string, SettingsBlock>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'settingsBlocks')
  }

  // this.ctx 是调用方插件的上下文，所以撤销动作归调用方。
  add(block: SettingsBlock): void {
    this.ctx.effect(() => {
      this.blocks.set(block.id, block)
      this.notify()
      return () => {
        // 同一个编号被别人重新放过，就不要误删别人的。
        if (this.blocks.get(block.id) !== block) return
        this.blocks.delete(block.id)
        this.notify()
      }
    }, `settingsBlocks.add(${block.id})`)
  }

  list(): SettingsBlock[] {
    return [...this.blocks.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}
