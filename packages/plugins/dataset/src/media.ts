// 素材的读取：量时长、转成 WAV。都在宿主一侧做，不交给计算端：
// 视频先在宿主转成音频，发给计算容器的只是音频，体积小得多。
// WAV 直接读文件头，最常见也最快；视频和其他格式交给 ffmpeg。
import { copyFile, open } from 'node:fs/promises'
import { convertToWav, InvalidMediaError, probeMediaDuration, type MediaTools } from '@cyrano/server-util/media'
import { wavDuration } from './wav'

export { InvalidMediaError }

async function wavHead(file: string): Promise<{ head: Buffer; size: number }> {
  const handle = await open(file, 'r')
  try {
    const size = (await handle.stat()).size
    const buffer = Buffer.alloc(Math.min(size, 1024 * 1024))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return { head: buffer.subarray(0, bytesRead), size }
  } finally {
    await handle.close()
  }
}

function isWav(head: Buffer): boolean {
  return head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE'
}

/** 量出素材里声音的时长（秒）。读不出声音抛 InvalidMediaError；ffprobe 自己跑不起来则原样抛出。 */
export async function probeMedia(file: string, tools: MediaTools): Promise<number> {
  const { head, size } = await wavHead(file)
  if (isWav(head)) {
    const duration = wavDuration(head, size)
    if (duration !== null && duration > 0) return duration
  }
  return probeMediaDuration(file, tools)
}

/** 把素材转成 WAV 放到 output。本来就是 WAV 的直接复制。 */
export async function toWav(
  input: string,
  output: string,
  tools: MediaTools,
  options: { signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<void> {
  const { head } = await wavHead(input)
  if (isWav(head)) return copyFile(input, output)
  await convertToWav(input, output, tools, options)
}
