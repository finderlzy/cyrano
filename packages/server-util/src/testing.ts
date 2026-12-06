// 测试用：ffmpeg 和 ffprobe 的替身。不在生产代码里用。
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MediaTools } from './media'

const fake = fileURLToPath(new URL('../testing/fake-media.mjs', import.meta.url))

/** 在 dir 下放 ffmpeg、ffprobe 两个替身，返回它们的路径。 */
export function installFakeMedia(dir: string): MediaTools {
  mkdirSync(dir, { recursive: true })
  const write = (tool: string) => {
    const file = join(dir, tool)
    writeFileSync(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} ${tool} "$@"\n`)
    chmodSync(file, 0o755)
    return file
  }
  return { ffmpeg: write('ffmpeg'), ffprobe: write('ffprobe') }
}
