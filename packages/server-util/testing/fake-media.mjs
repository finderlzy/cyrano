// ffmpeg 和 ffprobe 的替身：认得 WAV 和内容为 “FAKEMEDIA <秒数>” 的假视频，输出约定与真工具相同。
// 用法：fake-media.mjs ffprobe|ffmpeg <原样的参数>
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'

const [tool, ...args] = process.argv.slice(2)

function fakeSeconds(data) {
  return Number(/^FAKEMEDIA ([\d.]+)/.exec(data.toString('utf8', 0, 64))?.[1] ?? 0)
}

function isWav(data) {
  return data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WAVE'
}

if (tool === 'ffprobe') {
  const data = readFileSync(args[args.length - 1])
  let duration = 0
  if (isWav(data)) duration = (data.length - 44) / data.readUInt32LE(28)
  else duration = fakeSeconds(data)
  if (!duration) {
    console.error('fake ffprobe: Invalid data found when processing input')
    process.exit(1)
  }
  console.log(JSON.stringify({ streams: [{ codec_type: 'audio' }], format: { duration: String(duration) } }))
} else if (tool === 'ffmpeg') {
  // 参数里 -i 后面是输入，最后一个是输出。WAV 原样复制；假视频换成等长的静音 WAV（16k 单声道）。
  const input = args[args.indexOf('-i') + 1]
  const output = args[args.length - 1]
  const data = readFileSync(input)
  if (isWav(data)) {
    copyFileSync(input, output)
  } else {
    const seconds = fakeSeconds(data)
    if (!seconds) {
      console.error('fake ffmpeg: cannot decode')
      process.exit(1)
    }
    const rate = 16000
    const size = Math.round(seconds * rate) * 2
    const header = Buffer.alloc(44)
    header.write('RIFF', 0)
    header.writeUInt32LE(36 + size, 4)
    header.write('WAVEfmt ', 8)
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(1, 22)
    header.writeUInt32LE(rate, 24)
    header.writeUInt32LE(rate * 2, 28)
    header.writeUInt16LE(2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36)
    header.writeUInt32LE(size, 40)
    writeFileSync(output, Buffer.concat([header, Buffer.alloc(size)]))
  }
} else {
  console.error(`fake-media: unknown tool ${tool}`)
  process.exit(2)
}
