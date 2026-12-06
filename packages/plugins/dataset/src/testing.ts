// 测试用的小工具：造带声音的 WAV。不在生产代码里用。

export interface ToneOptions {
  seconds: number
  /** 振幅，1 为满幅；超过 1 的部分被削掉，用来造爆音。 */
  amplitude: number
  frequency?: number
  sampleRate?: number
}

/** 16 位单声道 PCM 的正弦波 WAV。 */
export function makeTone({ seconds, amplitude, frequency = 220, sampleRate = 16000 }: ToneOptions): Buffer {
  const samples = Math.round(seconds * sampleRate)
  const data = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index++) {
    const value = Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * frequency * index) / sampleRate)))
    data.writeInt16LE(Math.round(value * 32767), index * 2)
  }
  return wrapPcm(data, { sampleRate, channels: 1, bits: 16, format: 1 })
}

/** 32 位浮点单声道的正弦波 WAV。 */
export function makeFloatWav(seconds: number, amplitude: number, sampleRate = 16000): Buffer {
  const samples = Math.round(seconds * sampleRate)
  const data = Buffer.alloc(samples * 4)
  for (let index = 0; index < samples; index++) {
    data.writeFloatLE(amplitude * Math.sin((2 * Math.PI * 220 * index) / sampleRate), index * 4)
  }
  return wrapPcm(data, { sampleRate, channels: 1, bits: 32, format: 3 })
}

/** 把几段 16 位单声道、采样率相同的 WAV 首尾相接。 */
export function concatWav(parts: Buffer[], sampleRate = 16000): Buffer {
  return wrapPcm(Buffer.concat(parts.map((part) => part.subarray(44))), { sampleRate, channels: 1, bits: 16, format: 1 })
}

function wrapPcm(data: Buffer, f: { sampleRate: number; channels: number; bits: number; format: number }): Buffer {
  const header = Buffer.alloc(44)
  const blockAlign = (f.channels * f.bits) / 8
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(f.format, 20)
  header.writeUInt16LE(f.channels, 22)
  header.writeUInt32LE(f.sampleRate, 24)
  header.writeUInt32LE(f.sampleRate * blockAlign, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(f.bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** 24 位整数的 WAV：格式合法但不在支持的范围内（只认 16 位整数和 32 位浮点）。 */
export function makePcm24(seconds: number, sampleRate = 16000): Buffer {
  return wrapPcm(Buffer.alloc(Math.round(seconds * sampleRate) * 3), { sampleRate, channels: 1, bits: 24, format: 1 })
}
