// 设置页上的位置的约定：设置插件的客户端部分提供它，环境、插件管理等插件的客户端部分往里放自己的一块。
// 两边互不引用代码，只认这里的类型。设置页不知道里面是什么，只按顺序排开。
import type { ComponentType } from 'react'

export interface SettingsBlock {
  id: string
  /** 从上到下的顺序，小的在上。 */
  order: number
  component: ComponentType
}

export interface SettingsBlocks {
  /** 放入一块。登记挂在调用方名下，调用方卸载时自动撤下。 */
  add(block: SettingsBlock): void
  list(): SettingsBlock[]
  /** 放入或撤下时通知。返回取消订阅的函数。 */
  subscribe(listener: () => void): () => void
}

declare module 'cordis' {
  interface Context {
    settingsBlocks: SettingsBlocks
  }
}
