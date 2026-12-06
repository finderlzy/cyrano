// 替身 train.py：按真脚本的约定读清单、在源码影子目录里产出权重和索引，报几次进度，最后一行给出产物的工作区路径。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { wavPitch } from './wav-pitch.mjs'

export default async function ([manifestPath]) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!manifest.entries.length) throw new Error('training data is empty')
  for (const file of manifest.entries) readFileSync(file)
  for (let epoch = 1; epoch <= manifest.epochs; epoch++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    console.log(`progress ${(epoch / manifest.epochs).toFixed(3)}`)
  }
  mkdirSync(join(process.cwd(), 'weights'), { recursive: true })
  mkdirSync(join(process.cwd(), 'logs', 'rvc_training'), { recursive: true })
  writeFileSync(join(process.cwd(), 'weights', 'rvc_training.pth'), `RVC-40K-v2 trained ${manifest.pitchMethod}`)
  writeFileSync(join(process.cwd(), 'logs', 'rvc_training', 'added.index'), 'RVC-INDEX')
  console.log(JSON.stringify({
    ok: true,
    result: {
      weights: '.source/weights/rvc_training.pth',
      index: '.source/logs/rvc_training/added.index',
      // 训练数据的音高中位数：各切片音高的中位数。
      pitchMedian: median(manifest.entries.map(wavPitch).filter((value) => value !== null)),
    },
  }))
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
