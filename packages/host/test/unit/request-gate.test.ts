import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { RequestGateServiceImpl } from '@cyrano/host/request-gate'

describe('请求门禁', () => {
  it('登记的门禁能拦下请求并返回统一错误', async () => {
    const ctx = new Context()
    await ctx.plugin(RequestGateServiceImpl)
    const plugin = ctx.plugin({
      name: 'guard',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.register((request) =>
          request.path === '/api/blocked'
            ? { code: 'blocked', message: '不许', details: {} }
            : null,
        )
      },
    })
    await plugin

    expect(await ctx.requestGate.check({ method: 'POST', path: '/api/blocked' })).toEqual({
      code: 'blocked',
      message: '不许',
      details: {},
    })
    expect(await ctx.requestGate.check({ method: 'GET', path: '/api/other' })).toBeNull()
  })

  it('插件关闭后它登记的门禁自动撤销', async () => {
    const ctx = new Context()
    await ctx.plugin(RequestGateServiceImpl)
    const plugin = ctx.plugin({
      name: 'guard',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.register(() => ({ code: 'blocked', message: '不许', details: {} }))
      },
    })
    await plugin
    expect(await ctx.requestGate.check({ method: 'POST', path: '/api/x' })).not.toBeNull()

    await plugin.dispose()
    expect(await ctx.requestGate.check({ method: 'POST', path: '/api/x' })).toBeNull()
  })

  it('多个门禁按登记顺序执行，第一个拦下的生效', async () => {
    const ctx = new Context()
    await ctx.plugin(RequestGateServiceImpl)
    const first = ctx.plugin({
      name: 'first',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.register(() => ({ code: 'first', message: '第一个', details: {} }))
      },
    })
    const second = ctx.plugin({
      name: 'second',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.register(() => ({ code: 'second', message: '第二个', details: {} }))
      },
    })
    await Promise.all([first, second])

    expect(await ctx.requestGate.check({ method: 'GET', path: '/api/x' })).toMatchObject({
      code: 'first',
    })
  })

  it('异步门禁会被等待', async () => {
    const ctx = new Context()
    await ctx.plugin(RequestGateServiceImpl)
    await ctx.plugin({
      name: 'async',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.register(async () => {
          await Promise.resolve()
          return { code: 'async', message: '异步', details: {} }
        })
      },
    })
    expect(await ctx.requestGate.check({ method: 'GET', path: '/api/x' })).toMatchObject({
      code: 'async',
    })
  })

  it('登记的豁免让匹配的请求不经过门禁，其余照旧；豁免随插件关闭撤销', async () => {
    const ctx = new Context()
    await ctx.plugin(RequestGateServiceImpl)
    await ctx.plugin({
      name: 'guard',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.register(() => ({ code: 'blocked', message: '不许', details: {} }))
      },
    })
    const exempting = ctx.plugin({
      name: 'exempting',
      inject: ['requestGate'],
      apply(ctx) {
        ctx.requestGate.exempt((request) => request.method === 'POST' && request.path === '/api/free')
      },
    })
    await exempting
    expect(await ctx.requestGate.check({ method: 'POST', path: '/api/free' })).toBeNull()
    expect(await ctx.requestGate.check({ method: 'POST', path: '/api/other' })).not.toBeNull()
    expect(await ctx.requestGate.check({ method: 'GET', path: '/api/free' })).not.toBeNull()

    await exempting.dispose()
    expect(await ctx.requestGate.check({ method: 'POST', path: '/api/free' })).not.toBeNull()
  })
})
