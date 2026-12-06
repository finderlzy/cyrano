// 直接读 WAV：时长和音量。切片都是 WAV，不用为这点事起 Python。
// 只认 16 位整数和 32 位浮点两种，其余返回 null，由调用方决定怎么办。

export interface WavStats {
  /** 秒。 */
  duration: number
  /** 峰值，0 到 1。 */
  peak: number
  /** 均方根，0 到 1。 */
  rms: number
  /** 削顶的采样点数：紧挨着前一个、取值相同、且接近峰值的点。 */
  clipped: number
}

interface Format {
  format: number
  channels: number
  bits: number
  byteRate: number
}

/** 读文件头，找到格式块和数据块。不是 WAV 返回 null。length 是 buffer 里实际有的数据长度，declared 是头里写的。 */
function locate(buffer: Buffer): { format: Format; start: number; length: number; declared: number } | null {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null
  }
  let format: Format | null = null
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      let code = buffer.readUInt16LE(body)
      // 扩展格式的真实编码在子格式的前两个字节。
      if (code === 0xfffe && body + 26 <= buffer.length) code = buffer.readUInt16LE(body + 24)
      format = {
        format: code,
        channels: buffer.readUInt16LE(body + 2),
        byteRate: buffer.readUInt32LE(body + 8),
        bits: buffer.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      if (!format) return null
      return { format, start: body, length: Math.min(size, buffer.length - body), declared: size }
    }
    offset = body + size + (size % 2)
  }
  return null
}

/**
 * 只读时长，不管编码。不是 WAV 返回 null。
 * head 只需包含到数据块开头，fileSize 给整个文件的大小；头里写的长度比文件长（被截断）时以实际的为准。
 */
export function wavDuration(head: Buffer, fileSize = head.length): number | null {
  const found = locate(head)
  if (!found || !found.format.byteRate) return null
  return Math.min(found.declared, fileSize - found.start) / found.format.byteRate
}

export function readWavStats(buffer: Buffer): WavStats | null {
  const found = locate(buffer)
  if (!found) return null
  const { format, start, length } = found
  const pcm16 = format.format === 1 && format.bits === 16
  const float32 = format.format === 3 && format.bits === 32
  if (!(pcm16 || float32) || !format.byteRate) return null

  const width = format.bits / 8
  const count = Math.floor(length / width)
  const read = pcm16
    ? (index: number) => buffer.readInt16LE(start + index * 2) / 32768
    : (index: number) => buffer.readFloatLE(start + index * 4)
  let peak = 0
  let sum = 0
  for (let index = 0; index < count; index++) {
    const value = Math.abs(read(index))
    if (value > peak) peak = value
    sum += value * value
  }
  // 削顶的样子：波形被压平在顶上，连续几个点取值完全一样。
  // 第二遍才能拿峰值作参照；太小的峰值不算，免得静音段的 0 被当成削顶。
  let clipped = 0
  if (peak > 0.3) {
    let previous = Number.NaN
    for (let index = 0; index < count; index++) {
      const value = read(index)
      if (Math.abs(value) >= peak * 0.99 && value === previous) clipped++
      previous = value
    }
  }
  return {
    duration: length / format.byteRate,
    peak: Math.min(1, peak),
    rms: count ? Math.sqrt(sum / count) : 0,
    clipped,
  }
}
