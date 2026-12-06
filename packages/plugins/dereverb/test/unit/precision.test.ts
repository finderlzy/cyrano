// 去混响、去背景音的脚本：一律全精度，算出无效数值时报清楚是哪个文件、哪一步、什么原因。
// 脚本要在装了显卡和 torch 的清洗环境里跑，这里只检查脚本的写法；真机结果见开发记录里的验证。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { pluginAsset } from '@cyrano/server-util'

const scripts = [
  { plugin: 'dereverb', file: 'dereverb.py', step: '去混响' },
  { plugin: 'separate', file: 'separate.py', step: '去背景音' },
]

describe.each(scripts)('$step脚本', ({ plugin, file, step }) => {
  const source = readFileSync(pluginAsset(plugin, `scripts/${file}`), 'utf8')

  it('不再按显卡开半精度：构造模型时 is_half 写死为 False', () => {
    expect(source).toMatch(/is_half=False,/)
    expect(source).not.toMatch(/is_half\s*=\s*device/)
    expect(source).not.toMatch(/\.half\(\)/)
  })

  it('算出无效数值时，错误里写明步骤和文件名，不说成素材没有声音', () => {
    expect(source).toContain(`${step}算出了无效数值`)
    expect(source).toContain('不是素材没有声音')
    // 只有输入本身全是静音时才说素材静音。
    expect(source).toContain('素材全是静音')
  })
})

describe('去混响的频谱代码', () => {
  it('合并频段的数组要清零，不能用不清零的 np.ndarray（否则内存垃圾随机混进 NaN）', () => {
    const source = readFileSync(pluginAsset('dereverb', 'scripts/vendor/lib/lib_v5/spec_utils.py'), 'utf8')
    expect(source).toMatch(/spec_s = np\.zeros\(/)
    expect(source).not.toMatch(/np\.ndarray\(/)
  })
})
