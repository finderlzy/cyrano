// 合成语言的判断：GSV 的 zh 已经包含英文，只有出现假名时才用 ja。
import { describe, expect, it } from 'vitest'
import { detectSynthesisLanguage } from '../../src/synthesis'

describe('detectSynthesisLanguage：合成时用哪种语言', () => {
  it('纯中文、中英混合、纯英文都用 zh', () => {
    expect(detectSynthesisLanguage('今天天气真好。')).toBe('zh')
    expect(detectSynthesisLanguage('今天天气真好，let us go。')).toBe('zh')
    expect(detectSynthesisLanguage('Hello world')).toBe('zh')
  })

  it('带平假名或片假名的日文、日英混合都用 ja', () => {
    expect(detectSynthesisLanguage('今日はいい天気ですね。')).toBe('ja')
    expect(detectSynthesisLanguage('これは test です。')).toBe('ja')
    expect(detectSynthesisLanguage('カタカナ')).toBe('ja')
  })

  it('空白和标点不影响判断', () => {
    expect(detectSynthesisLanguage('  ')).toBe('zh')
    expect(detectSynthesisLanguage('123，。')).toBe('zh')
  })
})
