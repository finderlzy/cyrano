import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, addApiErrorListener, apiRequest } from '@cyrano/client-util'

afterEach(() => {
  vi.unstubAllGlobals()
})

function respond(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  )
}

describe('接口请求', () => {
  it('失败时抛带错误码的 ApiError，并先通知监听者', async () => {
    respond(409, { code: 'environment_not_ready', message: '环境没装好', details: { status: 'not_installed' } })
    const seen: string[] = []
    const stop = addApiErrorListener((error) => seen.push(error.code))

    await expect(apiRequest('/api/demo/notes', { method: 'POST' })).rejects.toBeInstanceOf(ApiError)
    expect(seen).toEqual(['environment_not_ready'])

    stop()
    await expect(apiRequest('/api/demo/notes', { method: 'POST' })).rejects.toBeInstanceOf(ApiError)
    expect(seen).toEqual(['environment_not_ready'])
  })

  it('成功时不通知监听者', async () => {
    respond(200, { ok: true })
    const listener = vi.fn()
    const stop = addApiErrorListener(listener)
    expect(await apiRequest('/api/x')).toEqual({ ok: true })
    expect(listener).not.toHaveBeenCalled()
    stop()
  })

  it('JSON 请求自动带 JSON 的内容类型；表单请求不带，交给浏览器补上边界参数', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await apiRequest('/api/x', { method: 'POST', body: JSON.stringify({ a: 1 }) })
    const jsonCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(new Headers(jsonCall[1].headers).get('content-type')).toBe('application/json')

    await apiRequest('/api/x', { method: 'POST', body: new FormData() })
    const formCall = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(new Headers(formCall[1].headers).has('content-type')).toBe(false)
  })
})
