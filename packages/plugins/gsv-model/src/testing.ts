// 测试用的小工具：生成指定时长的 WAV。
// 时长精确可控，测试才能卡在 3 秒、10 秒这样的边界上。

/** 16 位单声道 PCM 的 WAV，静音。 */
export function makeWav(seconds: number, sampleRate = 16000): Buffer {
  const samples = Math.round(seconds * sampleRate)
  const dataSize = samples * 2
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, Buffer.alloc(dataSize)])
}
