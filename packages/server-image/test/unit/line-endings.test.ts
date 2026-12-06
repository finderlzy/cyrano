// Windows 上用 git 检出时，默认会把文本文件的换行改成 CRLF。
// 进到容器里要执行或解析的文件（脚本、Python、锁定文件、编排文件、Dockerfile）带着 CR 会直接出错，所以固定成 LF。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const attributes = readFileSync(fileURLToPath(new URL('../../../../.gitattributes', import.meta.url)), 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))

describe('.gitattributes', () => {
  it.each(['*.sh', '*.py', '*.mjs', '*.yaml', '*.lock', '*.json', 'Dockerfile', '*.txt'])('%s 固定成 LF', (pattern) => {
    expect(attributes).toContain(`${pattern} text eol=lf`)
  })
})
