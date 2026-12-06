// 替身 pitch.py：用过零点数估算输入的音高中位数，和真脚本一样最后一行给出 JSON；没有有声段时报 null。
import { readFileSync } from 'node:fs'
import { wavPitch } from './wav-pitch.mjs'

export default function ([manifestPath]) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  console.log(JSON.stringify({ ok: true, result: { pitchMedian: wavPitch(manifest.input) } }))
}
