import { describe, expect, it } from 'vitest'
import { AppError, parsePagination, readJsonObject, requireString } from '@cyrano/server-util'
import { ErrorCodes } from '@cyrano/shared'

describe('AppError', () => {
  it('输出统一的错误响应体', () => {
    const error = new AppError(422, 'reference_duration_out_of_range', '时长不对', { duration: 12.4 })
    expect(error.toBody()).toEqual({
      code: 'reference_duration_out_of_range',
      message: '时长不对',
      details: { duration: 12.4 },
    })
  })

  it('details 默认为空对象', () => {
    expect(AppError.badRequest('格式不对').toBody()).toEqual({
      code: ErrorCodes.invalidRequest,
      message: '格式不对',
      details: {},
    })
  })
})

describe('parsePagination', () => {
  it('缺省时使用第一页和默认大小', () => {
    expect(parsePagination(new URLSearchParams())).toEqual({ page: 1, size: 20 })
  })

  it('读取合法参数', () => {
    expect(parsePagination(new URLSearchParams('page=3&size=50'))).toEqual({ page: 3, size: 50 })
  })

  it('page 小于 1 时报错', () => {
    expect(() => parsePagination(new URLSearchParams('page=0'))).toThrowError(/page/)
  })

  it('size 超出范围时报错', () => {
    expect(() => parsePagination(new URLSearchParams('size=101'))).toThrowError(/size/)
  })
})

describe('readJsonObject', () => {
  it('拒绝非对象的 JSON', async () => {
    const req = { json: async () => [1, 2, 3] } as never
    await expect(readJsonObject(req)).rejects.toMatchObject({ status: 400 })
  })

  it('拒绝非法 JSON', async () => {
    const req = {
      json: async () => {
        throw new SyntaxError('bad')
      },
    } as never
    await expect(readJsonObject(req)).rejects.toMatchObject({ code: ErrorCodes.invalidJson })
  })
})

describe('requireString', () => {
  it('拒绝空白字符串', () => {
    expect(() => requireString({ text: '   ' }, 'text')).toThrowError(/text/)
  })

  it('返回原始字符串', () => {
    expect(requireString({ text: '你好' }, 'text')).toBe('你好')
  })
})
