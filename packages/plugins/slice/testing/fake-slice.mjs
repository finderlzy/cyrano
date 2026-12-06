// slice.py 的替身：不找停顿，按 fake-gsv.json 里的 sliceSeconds 依次切。
// sliceSeconds 是数字就每段一样长，是数组就按顺序取各段的长度（用完了按最后一个）；不够一段的尾巴丢掉。
// 只认 16 位 PCM 的 WAV，采样数据原样保留，所以切片的音量与素材里对应的那段一致。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, parse } from 'node:path'

function wav(data, rate, channels) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

export default async function slice([input, output]) {
  const behaviour = JSON.parse(readFileSync(join(process.env.CYRANO_FAKE_GSV, 'fake-gsv.json'), 'utf8'))
  const lengths = [].concat(behaviour.sliceSeconds ?? 5)
  const files = readdirSync(input).filter((name) => !name.startsWith('.')).sort()
  for (const [fileIndex, name] of files.entries()) {
    await new Promise((resolve) => setTimeout(resolve, behaviour.stepMs ?? 0))
    const source = readFileSync(join(input, name))
    const channels = source.readUInt16LE(22)
    const rate = source.readUInt32LE(24)
    const data = source.subarray(44)
    const frame = channels * 2
    let offset = 0
    let index = 0
    for (;;) {
      const seconds = lengths[Math.min(index, lengths.length - 1)]
      const size = Math.round(seconds * rate) * frame
      if (offset + size > data.length) break
      index++
      const piece = data.subarray(offset, offset + size)
      writeFileSync(join(output, `${parse(name).name}_${String(index).padStart(4, '0')}.wav`), wav(piece, rate, channels))
      offset += size
    }
    console.log(`fake slice: ${name} -> ${index}`)
    console.log(`progress ${(fileIndex + 1) / files.length}`)
  }
}
