// 环境未就绪时：任务的查询照常，取消和重试按 docs/api.md 1.2 节返回 409 environment_not_ready。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startHarness, type Harness } from './helpers'

let h: Harness
beforeEach(async () => {
  h = await startHarness({ environmentNotReady: true })
})
afterEach(async () => {
  await h.close()
})

describe('环境未就绪', () => {
  it('查询接口照常可用', async () => {
    expect((await h.request('/api/tasks')).status).toBe(200)
    expect((await h.request('/api/tasks/1')).status).toBe(404)
  })

  it('取消、重试返回 409 environment_not_ready', async () => {
    for (const action of ['cancel', 'retry']) {
      const reply = await h.send('POST', `/api/tasks/1/${action}`)
      expect(reply.status, action).toBe(409)
      expect(reply.body.code).toBe('environment_not_ready')
    }
  })
})
