// 量音频时长，用来在登记参考音频时拦下不合要求的文件。
//
// WAV 直接读文件头：最常见，也最快。其他格式（mp3、flac 等）在宿主一侧交给 ffprobe，不用显卡，不经计算端。
import { open } from 'node:fs/promises'

/** 文件读不出音频：格式不认识或已损坏。 */
export class InvalidAudioError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidAudioError'
  }
}

/**
 * 从 WAV 的头部算出时长（秒）。不是 WAV 返回 null；是 WAV 但损坏则抛 InvalidAudioError。
 * 只依赖“每秒字节数”和数据长度，所以不挑采样率、声道数和位深。
 * data 块的长度写成 0xFFFFFFFF（边录边写）或比文件长（被截断）时，以实际有的数据为准。
 * 传入的数据只要包含到 data 块开头即可，totalSize 给整个文件的大小。
 */
export function wavDuration(head: Buffer, totalSize = head.length): number | null {
  if (head.length < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
    return null
  }
  let byteRate = 0
  let offset = 12
  while (offset + 8 <= head.length) {
    const id = head.toString('ascii', offset, offset + 4)
    const size = head.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      if (body + 12 > head.length) break
      byteRate = head.readUInt32LE(body + 8)
    } else if (id === 'data') {
      if (!byteRate) throw new InvalidAudioError('WAV 文件缺少格式信息')
      const available = Math.max(0, totalSize - body)
      return Math.min(size, available) / byteRate
    }
    // 块按偶数字节对齐。
    offset = body + size + (size % 2)
  }
  throw new InvalidAudioError(byteRate ? 'WAV 文件缺少音频数据' : 'WAV 文件缺少格式信息')
}

/** 量其他格式的时长；读不出声音时抛错，由调用方换成 InvalidAudioError。 */
export type DurationProbe = (file: string) => Promise<number>

/**
 * 量出音频文件的时长（秒）。读不出音频抛 InvalidAudioError；
 * ffprobe 自己跑不起来（没装）则原样抛出，不冤枉用户的文件。
 */
export async function probeDuration(file: string, probe: DurationProbe): Promise<number> {
  const handle = await open(file, 'r')
  let head: Buffer
  let size: number
  try {
    size = (await handle.stat()).size
    // 文件头里的各个块通常很小，读前 1 MB 足够找到 data 块。
    const buffer = Buffer.alloc(Math.min(size, 1024 * 1024))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    head = buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
  const fromHeader = wavDuration(head, size)
  if (fromHeader !== null) return fromHeader
  try {
    return await probe(file)
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidMediaError') throw new InvalidAudioError('格式不认识或文件已损坏')
    throw error
  }
}

const byExtension: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
}

/** 试听用的媒体类型。先看内容，因为上传的文件名可能是任何东西；认不出再看扩展名。 */
export function audioMediaType(head: Buffer, ext: string): string {
  const magic = head.toString('latin1', 0, 4)
  if (wavDurationHeader(head)) return 'audio/wav'
  if (magic === 'fLaC') return 'audio/flac'
  if (magic === 'OggS') return 'audio/ogg'
  if (magic.startsWith('ID3') || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg'
  return byExtension[ext.toLowerCase()] ?? 'application/octet-stream'
}

function wavDurationHeader(head: Buffer): boolean {
  return head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE'
}
