// 替身脚本共用：用过零点数估算 16 位单声道 WAV 的音高（赫兹），只对测试用的正弦波可靠；静音返回 null。
import { readFileSync } from 'node:fs'

export function wavPitch(file) {
  const data = readFileSync(file)
  if (data.length < 46 || data.toString('ascii', 0, 4) !== 'RIFF') return null
  const sampleRate = data.readUInt32LE(24)
  const samples = Math.floor((data.length - 44) / 2)
  let crossings = 0
  let previous = data.readInt16LE(44)
  let loud = false
  for (let index = 1; index < samples; index++) {
    const value = data.readInt16LE(44 + index * 2)
    if (Math.abs(value) > 300) loud = true
    if (previous < 0 && value >= 0) crossings++
    previous = value
  }
  return loud && crossings ? Math.round((crossings * sampleRate) / samples) : null
}
