// 替身 convert.py：把输入原样当输出，所以输出时长等于输入；最后一行报成功。
// 清单里的变调必须是 -24 到 24 的整数，和真脚本一样不合格就失败，并把用的值打到日志里供测试核对。
import { copyFileSync, readFileSync } from 'node:fs'

export default function ([manifestPath]) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const shift = manifest.pitchShift
  if (!Number.isInteger(shift) || shift < -24 || shift > 24) throw new Error(`invalid pitch shift: ${shift}`)
  console.log(`pitch_shift ${shift}`)
  copyFileSync(manifest.input, manifest.output)
  console.log(JSON.stringify({ ok: true, result: { duration: 0, pitchShift: shift } }))
}
