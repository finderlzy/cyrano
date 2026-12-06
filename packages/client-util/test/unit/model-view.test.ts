// 角色页模型表和导入确认里用的显示文字，对着 docs/ui.md 第 3 节：
// 模型表每行写名字、基于哪个数据集版本、训练或导入的时间、是不是默认；导入前列出选中的文件（文件名、大小、类型）。
import { describe, expect, it } from 'vitest'
import { fileTotalText, formatFileSize, formatModelTime, voiceMarkLabel } from '../../src/model-view'

describe('formatFileSize：文件大小', () => {
  it('不到 1 KB 写字节，不到 1 MB 写 KB，再大写 MB（一位小数），GB 同理', () => {
    expect(formatFileSize(0)).toBe('0 B')
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(1536)).toBe('1.5 KB')
    expect(formatFileSize(340 * 1024)).toBe('340 KB')
    expect(formatFileSize(12.4 * 1024 * 1024)).toBe('12.4 MB')
    expect(formatFileSize(2.25 * 1024 * 1024 * 1024)).toBe('2.3 GB')
  })
})

describe('formatModelTime：训练或导入的时间', () => {
  it('写成“月-日 时:分”，按本地时间', () => {
    expect(formatModelTime(new Date(2026, 10, 28, 20, 15).toISOString())).toBe('11-28 20:15')
    expect(formatModelTime(new Date(2026, 0, 3, 4, 5).toISOString())).toBe('01-03 04:05')
  })

  it('读不懂的时间原样给回去', () => {
    expect(formatModelTime('不是时间')).toBe('不是时间')
  })
})

describe('voiceMarkLabel：出声方式的叫法', () => {
  it('变声、TTS、静音，不出现引擎名', () => {
    expect(voiceMarkLabel('conversion')).toBe('变声')
    expect(voiceMarkLabel('tts')).toBe('TTS')
    expect(voiceMarkLabel('mute')).toBe('静音')
  })
})

describe('fileTotalText：文件多时表头上方的合计', () => {
  it('写“共几个文件、共多大”', () => {
    expect(fileTotalText([{ size: 1024 * 1024 }, { size: 512 * 1024 }, { size: 0 }])).toBe('共 3 个文件、共 1.5 MB')
    expect(fileTotalText(Array.from({ length: 600 }, () => ({ size: 2 * 1024 * 1024 })))).toBe('共 600 个文件、共 1.2 GB')
  })
})
