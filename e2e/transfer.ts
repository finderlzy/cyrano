// 端到端测试用：检查交给 GSV 的权重是宿主上那对文件传到计算容器的模型缓存里的，而不是宿主的路径。
// 模型缓存按内容摘要存，路径里带着摘要，所以计算容器是不是单独的容器都能这样核对。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect } from '@playwright/test'

const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

export function expectTransferredWeights(used: { gpt: string; sovits: string }, local: { gpt: string; sovits: string }): void {
  for (const key of ['gpt', 'sovits'] as const) {
    expect(used[key]).not.toBe(local[key])
    expect(used[key]).toContain(`/cache/${digest(local[key])}/`)
  }
}
