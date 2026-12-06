import { describe, expect, it } from 'vitest'
import type { LineSourceProvider, VoiceSourceProvider } from '@cyrano/shared'
import { LineSourceRegistry, VoiceSourceRegistry } from '../../src/registry'

const voice = (id: string, scope?: 'line' | 'track'): VoiceSourceProvider => ({
  id,
  title: id,
  description: '',
  scope,
  check: () => null,
  synthesize: async () => undefined,
})

describe('声音来源的默认选择', () => {
  it('字幕配音默认第一个逐句的，变声配音默认第一个整条音轨变声的，互不串', () => {
    const registry = new VoiceSourceRegistry()
    registry.add(voice('rvc', 'track'), () => null)
    registry.add(voice('gsv'), () => null)
    expect(registry.first('line')?.id).toBe('gsv')
    expect(registry.first('track')?.id).toBe('rvc')
    expect(registry.list().map((item) => [item.id, item.scope])).toEqual([['rvc', 'track'], ['gsv', 'line']])
  })

  it('列表里带出声方式：整条音轨变声是变声，逐句合成是 TTS；按出声方式取默认来源', () => {
    const registry = new VoiceSourceRegistry()
    registry.add(voice('rvc', 'track'), () => null)
    registry.add(voice('gsv'), () => null)
    expect(registry.list().map((item) => [item.id, item.category, item.categoryLabel])).toEqual([
      ['rvc', 'convert', '变声'],
      ['gsv', 'tts', 'TTS'],
    ])
    expect(registry.firstOf('convert')?.id).toBe('rvc')
    expect(registry.firstOf('tts')?.id).toBe('gsv')
  })

  it('没有这一类的来源时没有默认', () => {
    const registry = new VoiceSourceRegistry()
    registry.add(voice('gsv'), () => null)
    expect(registry.first('track')).toBeUndefined()
  })
})

describe('台词来源的默认选择', () => {
  const lineSource = (id: string, input?: 'file' | 'audio' | 'text'): LineSourceProvider => ({
    id,
    title: id,
    description: '',
    input,
    extensions: input === 'audio' ? [] : ['.srt'],
  })

  it('导入文件时默认第一个要文件的，识别默认第一个要音轨的；列表里标出各自要什么', () => {
    const registry = new LineSourceRegistry()
    registry.add(lineSource('asr', 'audio'), () => null)
    registry.add(lineSource('srt'), () => null)
    expect(registry.first()?.id).toBe('srt')
    expect(registry.firstAudio()?.id).toBe('asr')
    expect(registry.list().map((item) => [item.id, item.input])).toEqual([['asr', 'audio'], ['srt', 'file']])
  })

  it('拆文稿的来源单独取，不会被当成导入文件的默认', () => {
    const registry = new LineSourceRegistry()
    registry.add(lineSource('script', 'text'), () => null)
    expect(registry.first()).toBeUndefined()
    expect(registry.firstText()?.id).toBe('script')
    registry.add(lineSource('srt'), () => null)
    expect(registry.first()?.id).toBe('srt')
  })
})
