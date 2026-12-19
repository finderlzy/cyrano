// 角色页上的位置的约定：角色插件的客户端部分提供它，数据集、GSV 和 RVC 的模型与训练与推理等插件的客户端部分往里放块。
// 位置不认识放进来的块是什么，只按顺序排开、把当前角色交给它；块之间互不引用代码，只认这里的类型。
// 登记挂在放入者名下：插件关掉，它放的块随之撤下。
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { Service, type Context } from 'cordis'
import type { Character } from '@cyrano/shared'
import type { BlockReport, CharacterStepId } from './character-steps'

/** 两个引擎：GSV 管 TTS，RVC 管变声。 */
export type EngineId = 'gsv' | 'rvc'

/** 每个块都拿到的：当前角色、“别的块改了数据”的信号，以及切步骤、切试听模型的办法。 */
export interface CharacterBlockContext {
  character: Character
  /** 任何块调用过 changed 就加一，块据此重新读自己的数据。 */
  revision: number
  /** 这个块改了数据（上传、训练完成、删除……），让别的块和角色列表重新读。 */
  changed(): void
  /** 切到另一步（例如模型这一块提示去校对）。 */
  goTo(step: CharacterStepId): void
  /** 点了模型表某一行的“试听”：模型这一步据此用这个引擎的模型试听。 */
  requestListen(engine: EngineId, modelId: number): void
  /** 这个引擎最近一次点了哪个模型试听；没有就是 null。 */
  listenRequest(engine: EngineId): ListenRequest | null
}

/** 四步里的块：没选中时也挂着，要报告状态，内容由角色页藏起来；只有选中才需要的重活（例如切片表）用 expanded 判断。 */
export interface StepBlockProps extends CharacterBlockContext {
  expanded: boolean
  /** 报告这一块的状态和摘要；没什么要说的（例如没有训练在跑）报告 null。 */
  report(report: BlockReport | null): void
}

/** 角色列表里小状态的一部分：报告一小段内容，没有就报告 null。 */
export interface StatusPartProps {
  character: Character
  revision: number
  report(part: ReactNode | null): void
}

/** 点了模型表里某一行的“试听”：试用区据此用这个模型做一次试听。nonce 每点一次加一。 */
export interface ListenRequest {
  modelId: number
  nonce: number
}

/** 模型这一步里某个引擎那一块的几个位置：表头旁的按钮、表里的行、试听区。 */
export interface EngineAreaProps extends CharacterBlockContext {
  listen: ListenRequest | null
}

/** 各位置放的块拿到的内容。 */
export interface CharacterSlotProps {
  material: StepBlockProps
  clean: StepBlockProps
  model: StepBlockProps
  reference: StepBlockProps
  status: StatusPartProps
  'model.gsv.actions': EngineAreaProps
  'model.gsv.rows': EngineAreaProps
  'model.gsv.trial': EngineAreaProps
  'model.rvc.actions': EngineAreaProps
  'model.rvc.rows': EngineAreaProps
  'model.rvc.trial': EngineAreaProps
}

export type CharacterSlotName = keyof CharacterSlotProps

export interface CharacterSlotItem<Props> {
  id: string
  /** 同一个位置里从上到下（从左到右）的顺序，小的在前。 */
  order: number
  component: ComponentType<Props>
}

export interface CharacterSlots {
  /** 放入一块。登记挂在调用方名下，调用方卸载时自动撤下。 */
  add<Name extends CharacterSlotName>(slot: Name, item: CharacterSlotItem<CharacterSlotProps[Name]>): void
  list<Name extends CharacterSlotName>(slot: Name): Array<CharacterSlotItem<CharacterSlotProps[Name]>>
  /** 放入或撤下时通知。返回取消订阅的函数。 */
  subscribe(listener: () => void): () => void
}

declare module 'cordis' {
  interface Context {
    characterSlots: CharacterSlots
  }
}

type AnyItem = CharacterSlotItem<never>

export class CharacterSlotService extends Service implements CharacterSlots {
  private readonly slots = new Map<string, Map<string, AnyItem>>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'characterSlots')
  }

  // this.ctx 是调用方插件的上下文，所以撤销动作归调用方。
  add<Name extends CharacterSlotName>(slot: Name, item: CharacterSlotItem<CharacterSlotProps[Name]>): void {
    this.ctx.effect(() => {
      const items = this.slots.get(slot) ?? new Map<string, AnyItem>()
      this.slots.set(slot, items)
      items.set(item.id, item as unknown as AnyItem)
      this.notify()
      return () => {
        // 同一位置同一编号被别人重新放过，就不要误删别人的。
        if (items.get(item.id) !== (item as unknown as AnyItem)) return
        items.delete(item.id)
        this.notify()
      }
    }, `characterSlots.add(${slot}:${item.id})`)
  }

  list<Name extends CharacterSlotName>(slot: Name): Array<CharacterSlotItem<CharacterSlotProps[Name]>> {
    const items = [...(this.slots.get(slot)?.values() ?? [])] as unknown as Array<CharacterSlotItem<CharacterSlotProps[Name]>>
    return items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}

/** 订阅一个位置：块增减时重画，返回当前的块。 */
export function useSlotItems<Name extends CharacterSlotName>(
  slots: CharacterSlots,
  slot: Name,
): Array<CharacterSlotItem<CharacterSlotProps[Name]>> {
  const [, setVersion] = useState(0)
  useEffect(() => slots.subscribe(() => setVersion((value) => value + 1)), [slots])
  return slots.list(slot)
}

/** 把一个引擎区位置里的块都画出来，每块拿到同样的内容。 */
export function EngineSlot<Name extends 'model.gsv.actions' | 'model.gsv.rows' | 'model.gsv.trial' | 'model.rvc.actions' | 'model.rvc.rows' | 'model.rvc.trial'>({
  slots,
  slot,
  ...props
}: { slots: CharacterSlots; slot: Name } & CharacterSlotProps[Name]) {
  const items = useSlotItems(slots, slot)
  return (
    <>
      {items.map((item) => {
        const Component = item.component as ComponentType<CharacterSlotProps[Name]>
        return <Component key={item.id} {...(props as unknown as CharacterSlotProps[Name])} />
      })}
    </>
  )
}
