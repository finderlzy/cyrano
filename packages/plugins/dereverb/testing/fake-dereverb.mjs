// dereverb.py 的替身：音频原样复制到输出目录，文件名不变。
import { copyFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export default async function dereverb([input, output]) {
  const behaviour = JSON.parse(readFileSync(join(process.env.CYRANO_FAKE_GSV, 'fake-gsv.json'), 'utf8'))
  const files = readdirSync(input).filter((name) => !name.startsWith('.')).sort()
  for (const [index, name] of files.entries()) {
    await new Promise((resolve) => setTimeout(resolve, behaviour.stepMs ?? 0))
    copyFileSync(join(input, name), join(output, name))
    console.log(`fake dereverb: ${name}`)
    console.log(`progress ${(index + 1) / files.length}`)
  }
}
