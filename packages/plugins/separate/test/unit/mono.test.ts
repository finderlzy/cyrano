// 去背景音遇到单声道素材：读进来是一维的，复制成两个声道再交给模型；以前在切块时 IndexError。
// 真模型要在装了显卡和 torch 的清洗环境里跑，这里用 mono_probe.py 把依赖换成替身，只看交给模型的形状。
// 本机的 python3 没装 numpy 时跳过。
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { pluginAsset } from '@cyrano/server-util'

const probe = fileURLToPath(new URL('./mono_probe.py', import.meta.url))
const vendor = pluginAsset('separate', 'scripts/vendor/bsroformer.py')
const hasNumpy = spawnSync('python3', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0

describe.skipIf(!hasNumpy)('去背景音：单声道素材', () => {
  it('复制成两个声道交给模型，存下的人声也是双声道', () => {
    const output = execFileSync('python3', ['-I', probe, vendor], { encoding: 'utf8' })
    expect(JSON.parse(output.trim().split('\n').at(-1)!)).toEqual({ mix: [2, 1000], vocal: [1000, 2] })
  })
})
