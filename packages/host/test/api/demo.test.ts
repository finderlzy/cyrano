import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTestHost, type TestHost } from '../helpers'

let test: TestHost

beforeEach(async () => {
  test = await makeTestHost()
})

afterEach(async () => {
  await test.close()
})

interface Note {
  id: number
  text: string
  createdAt: string
}

describe('示例插件接口', () => {
  it('分页列出记录，字段为小驼峰', async () => {
    const response = await test.request('/api/demo/notes')
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ page: 1, size: 20 })
    expect(response.body.total).toBeGreaterThanOrEqual(1)
    const note: Note = response.body.items[0]
    expect(note).toMatchObject({ id: expect.any(Number), text: expect.any(String) })
    expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false)
  })

  it('按 page 和 size 分页并返回总数', async () => {
    await test.request('/api/demo/notes', {
      method: 'POST',
      body: JSON.stringify({ text: '第二条' }),
    })
    const response = await test.request('/api/demo/notes?page=1&size=1')
    expect(response.status).toBe(200)
    expect(response.body.items).toHaveLength(1)
    expect(response.body.total).toBeGreaterThanOrEqual(2)
  })

  it('创建记录返回 201 和新资源', async () => {
    const response = await test.request('/api/demo/notes', {
      method: 'POST',
      body: JSON.stringify({ text: '新的记录' }),
    })
    expect(response.status).toBe(201)
    expect(response.body).toMatchObject({ id: expect.any(Number), text: '新的记录' })

    const single = await test.request(`/api/demo/notes/${response.body.id}`)
    expect(single.status).toBe(200)
    expect(single.body).toMatchObject({ id: response.body.id, text: '新的记录' })
  })

  it('文本为空时返回 400', async () => {
    const response = await test.request('/api/demo/notes', {
      method: 'POST',
      body: JSON.stringify({ text: '   ' }),
    })
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ code: 'invalid_request', details: {} })
  })

  it('分页参数不合法时返回 400', async () => {
    const page = await test.request('/api/demo/notes?page=0')
    expect(page.status).toBe(400)
    expect(page.body).toMatchObject({ code: 'invalid_pagination', details: {} })

    const size = await test.request('/api/demo/notes?size=101')
    expect(size.status).toBe(400)
    expect(size.body).toMatchObject({ code: 'invalid_pagination', details: {} })
  })

  it('记录不存在时返回 404', async () => {
    const response = await test.request('/api/demo/notes/999999')
    expect(response.status).toBe(404)
    expect(response.body).toMatchObject({ code: 'demo_note_not_found', details: {} })
  })

  it('删除返回 204，再删返回 404', async () => {
    const created = await test.request('/api/demo/notes', {
      method: 'POST',
      body: JSON.stringify({ text: '待删除' }),
    })
    const deleted = await test.request(`/api/demo/notes/${created.body.id}`, { method: 'DELETE' })
    expect(deleted.status).toBe(204)
    expect(deleted.body).toBeNull()

    const again = await test.request(`/api/demo/notes/${created.body.id}`, { method: 'DELETE' })
    expect(again.status).toBe(404)
  })

  it('关闭再打开插件后数据仍在', async () => {
    const created = await test.request('/api/demo/notes', {
      method: 'POST',
      body: JSON.stringify({ text: '跨开关保留' }),
    })

    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })

    const response = await test.request('/api/demo/notes?size=100')
    expect(response.status).toBe(200)
    expect(
      response.body.items.some((note: Note) => note.id === created.body.id && note.text === '跨开关保留'),
    ).toBe(true)
  })

  it('关闭数据库插件后示例插件的接口也消失，重新开启后数据仍在', async () => {
    const created = await test.request('/api/demo/notes', {
      method: 'POST',
      body: JSON.stringify({ text: '数据库重启后保留' }),
    })

    await test.request('/api/plugins/database', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    const unavailable = await test.request('/api/demo/notes')
    expect(unavailable.status).toBe(409)
    expect(unavailable.body.details).toEqual({ plugin: 'demo' })

    await test.request('/api/plugins/database', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    await test.request('/api/plugins/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })

    const response = await test.request('/api/demo/notes?size=100')
    expect(
      response.body.items.some((note: Note) => note.id === created.body.id),
    ).toBe(true)
  })
})
