import { describe, expect, it } from 'vitest'
import { AppError } from '@cyrano/server-util'
import { parseSrt, plainText } from '../../src/parse'

describe('srt 解析', () => {
  it('BOM、CRLF、序号缺失都能读', () => {
    const content = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n第一句\r\n\r\n00:00:03.000 --> 00:00:04.000\r\n第二句\r\n'
    expect(parseSrt(content)).toEqual({
      lines: [
        { start: 1, end: 2.5, text: '第一句' },
        { start: 3, end: 4, text: '第二句' },
      ],
      skipped: 0,
    })
  })

  it('序号不连续、缺序号都行', () => {
    const content = `5
00:00:01,000 --> 00:00:02,000
一句
9
00:00:03,000 --> 00:00:04,000
二句
`
    expect(parseSrt(content).lines.map((line) => line.text)).toEqual(['一句', '二句'])
  })

  it('多行字幕并成一句，简单 HTML 标签去掉', () => {
    const content = `1
00:00:01,000 --> 00:00:02,000
<i>你好</i><br>世界
第二行
`
    expect(parseSrt(content).lines[0]!.text).toBe('你好 世界 第二行')
  })

  it('空字幕跳过，并记下跳过了几条', () => {
    const content = `1
00:00:01,000 --> 00:00:02,000
<i></i>

2
00:00:03,000 --> 00:00:04,000
有字
`
    expect(parseSrt(content)).toEqual({
      lines: [{ start: 3, end: 4, text: '有字' }],
      skipped: 1,
    })
  })

  it('时间轴缺失、时间不合法都带上行号报错', () => {
    try {
      parseSrt('1\n00:00:01,000 --> 00:00:02,000\n一句\n\n2\n没有时间轴\n')
      throw new Error('应该报错')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('srt_parse_failed')
      expect((error as AppError).details.line).toBe(6)
    }

    try {
      parseSrt('1\n00:00:05,000 --> 00:00:04,000\n一句\n')
      throw new Error('应该报错')
    } catch (error) {
      expect((error as AppError).details.line).toBe(2)
      expect((error as AppError).details.reason).toContain('结束时间')
    }
  })

  it('不是 UTF-8 或根本不是 srt 时给出明确错误', () => {
    expect(() => parseSrt(Buffer.from([0xff, 0xfe, 0x00]))).toThrowError(/UTF-8/)
    expect(() => parseSrt('随便写点东西')).toThrowError(/时间轴/)
  })

  it('转义和空白处理', () => {
    expect(plainText('  <b>A</b>&nbsp;&amp;&nbsp;B  ')).toBe('A & B')
  })
})
