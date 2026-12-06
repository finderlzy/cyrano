import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { UiService, type PageDefinition } from '@cyrano/client-util'

function page(id: string, order: number): PageDefinition {
  return {
    id,
    path: `/${id}`,
    title: id,
    nav: { label: id, order },
    component: () => null,
  }
}

function consumer(ctx: Context) {
  ctx.ui.addPage(page('demo', 10))
  ctx.ui.addPage(page('plugins', 100))
}
consumer.inject = ['ui']

describe('客户端界面服务', () => {
  it('插件登记的页面在关闭时撤下', async () => {
    const ctx = new Context()
    await ctx.plugin(UiService)
    const fiber = ctx.plugin(consumer)
    await fiber
    expect(ctx.ui.list().map((p) => p.id)).toEqual(['demo', 'plugins'])

    await fiber.dispose()
    expect(ctx.ui.list()).toEqual([])
  })

  it('页面按导航顺序排列，并通知订阅者', async () => {
    const ctx = new Context()
    await ctx.plugin(UiService)
    let calls = 0
    ctx.ui.subscribe(() => calls++)
    const fiber = ctx.plugin(consumer)
    await fiber
    expect(calls).toBe(2)
    expect(ctx.ui.list().map((p) => p.id)).toEqual(['demo', 'plugins'])
    await fiber.dispose()
    expect(calls).toBe(4)
  })

  it('不进导航的页面排在进导航的后面', async () => {
    const ctx = new Context()
    await ctx.plugin(UiService)
    function plugin(inner: Context) {
      inner.ui.addPage({ id: 'x', path: '/x', title: 'X', component: () => null })
      inner.ui.addPage(page('demo', 10))
    }
    plugin.inject = ['ui']
    await ctx.plugin(plugin)
    expect(ctx.ui.list().map((item) => item.id)).toEqual(['demo', 'x'])
  })

  it('顶栏右侧的小块按顺序排，随插件撤下，并通知订阅者', async () => {
    const ctx = new Context()
    await ctx.plugin(UiService)
    let calls = 0
    ctx.ui.subscribe(() => calls++)
    function plugin(inner: Context) {
      inner.ui.addTopbarItem({ id: 'b', order: 20, component: () => null })
      inner.ui.addTopbarItem({ id: 'a', order: 10, component: () => null })
    }
    plugin.inject = ['ui']
    const fiber = ctx.plugin(plugin)
    await fiber
    expect(ctx.ui.topbarItems().map((item) => item.id)).toEqual(['a', 'b'])
    await fiber.dispose()
    expect(ctx.ui.topbarItems()).toEqual([])
    expect(calls).toBe(4)
  })

  it('任务所属者（角色、配音工程）按类型登记，随插件撤下', async () => {
    const ctx = new Context()
    await ctx.plugin(UiService)
    function plugin(inner: Context) {
      inner.ui.addTaskOwner({
        type: 'character',
        label: '角色',
        path: (id) => `/characters?id=${id}`,
        names: async () => new Map([[3, '伊吕波']]),
      })
    }
    plugin.inject = ['ui']
    const fiber = ctx.plugin(plugin)
    await fiber
    const owner = ctx.ui.taskOwner('character')!
    expect(owner.path(3)).toBe('/characters?id=3')
    expect((await owner.names()).get(3)).toBe('伊吕波')
    expect(ctx.ui.taskOwner('dubbing')).toBeUndefined()
    await fiber.dispose()
    expect(ctx.ui.taskOwner('character')).toBeUndefined()
  })
})
