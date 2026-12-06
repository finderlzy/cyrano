import { describe, expect, it } from 'vitest'
import { ApiError } from '@cyrano/client-util'
import { languageLabel, messageOf } from '../../src/client/view'

describe('角色页面的显示文字', () => {
  it('语言用中文名', () => {
    expect(languageLabel('zh')).toBe('中文')
    expect(languageLabel('ja')).toBe('日语')
  })

  it('接口错误直接给后端写好的文案，其他错误给它的描述', () => {
    expect(messageOf(new ApiError(422, { code: 'x', message: '名字不能为空', details: {} }))).toBe('名字不能为空')
    expect(messageOf(new Error('网络断了'))).toBe('网络断了')
    expect(messageOf('怪东西')).toBe('怪东西')
  })
})
