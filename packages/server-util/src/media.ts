// 宿主一侧的音视频处理：量时长、转成 WAV。用 ffmpeg，不用显卡，所以不交给计算端。
// ffmpeg 在服务器容器里；开发时用系统里的，或者由 CYRANO_FFMPEG、CYRANO_FFPROBE 指定。
import { open } from 'node:fs/promises'
import { buildChildEnv, ProcessError, runManaged } from './process'

export interface MediaTools {
  ffmpeg: string
  ffprobe: string
}

/** 默认的 ffmpeg 和 ffprobe：环境变量指定的，或者 PATH 里的。 */
export function defaultMediaTools(): MediaTools {
  return {
    ffmpeg: process.env.CYRANO_FFMPEG || 'ffmpeg',
    ffprobe: process.env.CYRANO_FFPROBE || 'ffprobe',
  }
}

/** 文件里读不出声音。 */
export class InvalidMediaError extends Error {
  constructor(
    message: string,
    readonly reason: string = '',
  ) {
    super(message)
    this.name = 'InvalidMediaError'
  }
}

// ffmpeg 不需要 Cyrano 的任何环境，只要系统路径；PATH 照常保留，找得到系统里的 ffmpeg。
const toolEnv = () => buildChildEnv(process.env, process.env.PATH ?? '')

/**
 * 量出文件里声音的时长（秒）。没有声音或格式不认识抛 InvalidMediaError；
 * ffprobe 本身跑不起来（没装）则原样抛出，不冤枉用户的文件。
 */
export async function probeMediaDuration(file: string, tools: MediaTools, signal?: AbortSignal): Promise<number> {
  const result = await runManaged(
    tools.ffprobe,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file],
    { env: toolEnv(), allowFailure: true, signal },
  )
  // 外壳找不到命令时退出码是 127：工具没装，不是文件的问题。
  if (result.code === 127) throw new ProcessError('command_failed', `无法运行 ${tools.ffprobe}`, { stderr: result.stderr.slice(-2000) })
  let info: { streams?: Array<{ codec_type?: string }>; format?: { duration?: string | number } } = {}
  try {
    info = JSON.parse(result.stdout || '{}')
  } catch {
    info = {}
  }
  const hasAudio = (info.streams ?? []).some((stream) => stream.codec_type === 'audio')
  const duration = Number(info.format?.duration ?? 0)
  if (result.code !== 0 || !hasAudio || !(duration > 0)) {
    // ffprobe 的原文可能带着临时路径，只放进 reason，不给用户看。
    throw new InvalidMediaError('没有可用的声音，或者格式不认识', result.stderr.slice(-2000))
  }
  return duration
}

/** 把一份素材的声音转成 44.1k 双声道 16 位 WAV。44.1k 双声道是去背景音模型要的格式，提前转好，后面的步骤不用各自再转。 */
export async function convertToWav(
  input: string,
  output: string,
  tools: MediaTools,
  options: { signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<void> {
  try {
    await runManaged(
      tools.ffmpeg,
      ['-nostdin', '-y', '-v', 'error', '-i', input, '-vn', '-acodec', 'pcm_s16le', '-ac', '2', '-ar', '44100', output],
      { env: toolEnv(), signal: options.signal, onLine: options.onLine },
    )
  } catch (error) {
    const exitCode = error instanceof ProcessError ? error.details.exitCode : undefined
    if (error instanceof ProcessError && error.code === 'command_failed' && exitCode !== undefined && exitCode !== 127) {
      throw new InvalidMediaError('素材转成 WAV 失败', String(error.details.stderr ?? ''))
    }
    throw error
  }
}

/**
 * 把一个 WAV 压成 FLAC：无损，采样率、声道、位深都不变，体积约减半。
 * 只用来省上传的流量，计算端收到后会还原成 WAV。
 */
export async function convertToFlac(
  input: string,
  output: string,
  tools: MediaTools,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  await runManaged(tools.ffmpeg, ['-nostdin', '-y', '-v', 'error', '-i', input, '-vn', '-c:a', 'flac', output], {
    env: toolEnv(),
    signal: options.signal,
  })
}

/** 一段视频的基本情况。 */
export interface VideoInfo {
  /** 秒。 */
  duration: number
  /** 有没有音轨。 */
  hasAudio: boolean
}

/** 量出视频的时长，并看出有没有音轨。没有视频或读不出时长抛 InvalidMediaError。 */
export async function probeVideo(file: string, tools: MediaTools, signal?: AbortSignal): Promise<VideoInfo> {
  const result = await runManaged(
    tools.ffprobe,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file],
    { env: toolEnv(), allowFailure: true, signal },
  )
  if (result.code === 127) throw new ProcessError('command_failed', `无法运行 ${tools.ffprobe}`, { stderr: result.stderr.slice(-2000) })
  let info: { streams?: Array<{ codec_type?: string }>; format?: { duration?: string | number } } = {}
  try {
    info = JSON.parse(result.stdout || '{}')
  } catch {
    info = {}
  }
  const streams = info.streams ?? []
  const duration = Number(info.format?.duration ?? 0)
  if (result.code !== 0 || !streams.some((stream) => stream.codec_type === 'video') || !(duration > 0)) {
    throw new InvalidMediaError('没有可用的画面，或者格式不认识', result.stderr.slice(-2000))
  }
  return { duration, hasAudio: streams.some((stream) => stream.codec_type === 'audio') }
}

/**
 * 只读一段内存里 WAV 的时长；不是 WAV 返回 null。
 * 合成的音频拿回来就量，不用为这点事再起一次 ffprobe。
 */
export function audioBufferDuration(buffer: Buffer): number | null {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null
  let byteRate = 0
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      byteRate = buffer.readUInt32LE(body + 8)
    } else if (id === 'data') {
      if (!byteRate) return null
      return Math.min(size, buffer.length - body) / byteRate
    }
    offset = body + size + (size % 2)
  }
  return null
}

/**
 * 从磁盘上的 WAV 里切出一段 [start, end)（秒），返回一份完整的 WAV。
 * 只读这一段的字节，整条音轨再长也不进内存；格式原样保留，不重新编码。
 * 不是 WAV、读不出格式，或者这一段落在音频之外，抛 InvalidMediaError。
 */
export async function sliceWavFile(file: string, start: number, end: number): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const size = (await handle.stat()).size
    const read = async (position: number, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, position)
      return buffer.subarray(0, bytesRead)
    }
    const head = await read(0, 12)
    if (head.length < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      throw new InvalidMediaError('不是 WAV 文件')
    }
    let format: Buffer | null = null
    let dataOffset = -1
    let dataSize = 0
    let position = 12
    while (position + 8 <= size) {
      const chunk = await read(position, 8)
      const id = chunk.toString('ascii', 0, 4)
      const length = chunk.readUInt32LE(4)
      if (id === 'fmt ') format = await read(position + 8, length)
      if (id === 'data') {
        dataOffset = position + 8
        // 边写边传的文件长度可能写成最大值，按文件实际大小算。
        dataSize = Math.min(length, size - dataOffset)
        break
      }
      position += 8 + length + (length % 2)
    }
    if (!format || format.length < 16 || dataOffset < 0) throw new InvalidMediaError('WAV 文件的头读不出来')
    const sampleRate = format.readUInt32LE(4)
    const blockAlign = format.readUInt16LE(12)
    if (!sampleRate || !blockAlign) throw new InvalidMediaError('WAV 文件的格式不对')
    const frames = Math.floor(dataSize / blockAlign)
    const first = Math.min(frames, Math.max(0, Math.round(start * sampleRate)))
    const last = Math.min(frames, Math.max(first, Math.round(end * sampleRate)))
    if (last <= first) throw new InvalidMediaError('要切的这一段不在音频里')
    const data = await read(dataOffset + first * blockAlign, (last - first) * blockAlign)
    const padded = format.length % 2
    const header = Buffer.alloc(20 + format.length + padded + 8)
    header.write('RIFF', 0, 'ascii')
    header.writeUInt32LE(header.length - 8 + data.length, 4)
    header.write('WAVE', 8, 'ascii')
    header.write('fmt ', 12, 'ascii')
    header.writeUInt32LE(format.length, 16)
    format.copy(header, 20)
    header.write('data', 20 + format.length + padded, 'ascii')
    header.writeUInt32LE(data.length, 24 + format.length + padded)
    return Buffer.concat([header, data])
  } finally {
    await handle.close()
  }
}
