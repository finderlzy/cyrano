import { describe, expect, it } from 'vitest'
import { ErrorCodes, type ErrorBody } from '@cyrano/shared'
import { EnvironmentChecker } from '../../src/checker'

const bad: ErrorBody = { code: ErrorCodes.environmentNotReady, message: '计算容器没有就绪', details: {} }

describe('环境检测', () => {
  it('没检测过：没就绪，compute 一步是未完成', () => {
    const checker = new EnvironmentChecker(async () => null)
    expect(checker.isReady()).toBe(false)
    expect(checker.status()).toMatchObject({ status: 'not_ready', steps: [{ id: 'compute', status: 'pending' }] })
  })

  it('检测通过：就绪，步骤已完成；没通过：没就绪，步骤失败并带上原因', async () => {
    let result: ErrorBody | null = null
    const checker = new EnvironmentChecker(async () => result)
    expect((await checker.check()).status).toBe('ready')
    expect(checker.isReady()).toBe(true)
    expect(checker.status().steps).toEqual([expect.objectContaining({ id: 'compute', status: 'done' })])

    result = bad
    const status = await checker.check()
    expect(status.status).toBe('not_ready')
    expect(status.steps[0]).toMatchObject({ status: 'failed', error: bad })
  })

  it('检测函数自己抛错：算没就绪，原因放进步骤，不往外抛', async () => {
    const checker = new EnvironmentChecker(async () => {
      throw new Error('炸了')
    })
    const status = await checker.check()
    expect(status.status).toBe('not_ready')
    expect(status.steps[0]!.error).toMatchObject({ code: ErrorCodes.environmentNotReady })
    expect(status.steps[0]!.error!.message).toContain('炸了')
  })

  it('ensureChecked：没检测过就先检测，检测过不再重复', async () => {
    let calls = 0
    const checker = new EnvironmentChecker(async () => {
      calls++
      return null
    })
    await checker.ensureChecked()
    await checker.ensureChecked()
    expect(calls).toBe(1)
  })

  it('检测进行中又来了请求：不并发跑，进行中的这次结束后再跑一次，最终结果以最后一次为准', async () => {
    let calls = 0
    let running = 0
    let maxRunning = 0
    let result: ErrorBody | null = bad
    const checker = new EnvironmentChecker(async () => {
      calls++
      running++
      maxRunning = Math.max(maxRunning, running)
      const answer = result
      await new Promise((resolve) => setTimeout(resolve, 20))
      running--
      return answer
    })
    const first = checker.check()
    // 第一次检测还没结束，状态已经变了，又来了两次请求：合并成一次补测。
    result = null
    const second = checker.check()
    const third = checker.check()
    await Promise.all([first, second, third])
    expect(maxRunning).toBe(1)
    expect(calls).toBe(2)
    expect(checker.isReady()).toBe(true)
  })
})
