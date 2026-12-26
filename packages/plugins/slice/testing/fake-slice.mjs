// slice.py 的替身：不找停顿，按 fake-gsv.json 里的 sliceSeconds 依次切。
// sliceSeconds 是数字就每段一样长，是数组就按顺序取各段的长度（用完了按最后一个）；不够一段的尾巴丢掉。
// 只认 16 位 PCM 的 WAV，采样数据原样保留，所以切片的音量与素材里对应的那段一致。
// 输入按素材分子目录时，产出也按子目录放，开始、做完一份打印 “start 编号”“done 编号”，和真脚本一样。
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, parse, relative } from 'node:path'

export const checksEachFile = true

// 输入目录里的文件，按相对路径排好，数字按大小排；子目录是一批里的各份素材，和真脚本一样。
function listInputs(input) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else found.push(relative(input, full).replaceAll('\\', '/'))
    }
  }
  walk(input)
  return found.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

const groupOf = (rel) => (rel.includes('/') ? rel.split('/')[0] : null)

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
  const files = listInputs(input)
  let group = null
  for (const [fileIndex, rel] of files.entries()) {
    if (groupOf(rel) !== group) {
      if (group !== null) console.log(`done ${group}`)
      group = groupOf(rel)
      if (group !== null) console.log(`start ${group}`)
    }
    await new Promise((resolve) => setTimeout(resolve, behaviour.stepMs ?? 0))
    globalThis.fakeFailFile?.(rel)
    const name = parse(rel).base
    const target = join(output, dirname(rel))
    mkdirSync(target, { recursive: true })
    const source = readFileSync(join(input, rel))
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
      writeFileSync(join(target, `${parse(name).name}_${String(index).padStart(4, '0')}.wav`), wav(piece, rate, channels))
      offset += size
    }
    console.log(`fake slice: ${name} -> ${index}`)
    console.log(`progress ${(fileIndex + 1) / files.length}`)
  }
  if (group !== null) console.log(`done ${group}`)
}
