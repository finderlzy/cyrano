// 角色页上的位置：各插件的客户端部分往里放块，角色页按顺序取用，插件关掉块随之撤下。
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { CharacterSlotService } from '@cyrano/client-util'

const Block = () => null

describe('角色页上的位置', () => {
  async function setup() {
    const ctx = new Context()
    await ctx.plugin(CharacterSlotService)
    return ctx
  }

  it('同一个位置里的块按顺序号排，顺序号相同按编号', async () => {
    const ctx = await setup()
    function plugin(inner: Context) {
      inner.characterSlots.add('model', { id: 'rvc', order: 20, component: Block })
      inner.characterSlots.add('model', { id: 'gsv', order: 10, component: Block })
      inner.characterSlots.add('model', { id: 'b-train', order: 30, component: Block })
      inner.characterSlots.add('model', { id: 'a-train', order: 30, component: Block })
    }
    plugin.inject = ['characterSlots']
    await ctx.plugin(plugin)
    expect(ctx.characterSlots.list('model').map((item) => item.id)).toEqual(['gsv', 'rvc', 'a-train', 'b-train'])
    expect(ctx.characterSlots.list('clean')).toEqual([])
  })

  it('块的登记挂在放入者名下：它关掉，块撤下，别人放的不受影响；增减时通知订阅者', async () => {
    const ctx = await setup()
    let calls = 0
    ctx.characterSlots.subscribe(() => calls++)
    function rvc(inner: Context) {
      inner.characterSlots.add('model', { id: 'rvc', order: 20, component: Block })
      inner.characterSlots.add('model.rvc.actions', { id: 'rvc-training', order: 10, component: Block })
    }
    rvc.inject = ['characterSlots']
    function gsv(inner: Context) {
      inner.characterSlots.add('model', { id: 'gsv', order: 10, component: Block })
    }
    gsv.inject = ['characterSlots']
    const rvcFiber = ctx.plugin(rvc)
    await rvcFiber
    await ctx.plugin(gsv)
    expect(calls).toBe(3)

    await rvcFiber.dispose()
    expect(ctx.characterSlots.list('model').map((item) => item.id)).toEqual(['gsv'])
    expect(ctx.characterSlots.list('model.rvc.actions')).toEqual([])
    expect(calls).toBe(5)
  })

  it('同一位置同一编号被别人重新放过：先放的撤下时不误删后放的', async () => {
    const ctx = await setup()
    const First = () => null
    const Second = () => null
    function a(inner: Context) {
      inner.characterSlots.add('clean', { id: 'x', order: 1, component: First })
    }
    a.inject = ['characterSlots']
    function b(inner: Context) {
      inner.characterSlots.add('clean', { id: 'x', order: 1, component: Second })
    }
    b.inject = ['characterSlots']
    const fiberA = ctx.plugin(a)
    await fiberA
    await ctx.plugin(b)
    await fiberA.dispose()
    expect(ctx.characterSlots.list('clean').map((item) => item.component)).toEqual([Second])
  })
})
