// dereverb.py 的替身：音频原样复制到输出目录，文件名不变；输入按素材分子目录时，产出也按子目录放，
// 开始、做完一份打印 “start 编号”“done 编号”，和真脚本一样。
// fake-gsv.json 里的 stepMs 让每个文件多花这么久，用来测排队、取消；failFiles 让做到那个文件时失败。
import { copyFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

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

export default async function dereverb([input, output]) {
  const behaviour = JSON.parse(readFileSync(join(process.env.CYRANO_FAKE_GSV, 'fake-gsv.json'), 'utf8'))
  const files = listInputs(input)
  let group = null
  for (const [index, rel] of files.entries()) {
    if (groupOf(rel) !== group) {
      if (group !== null) console.log(`done ${group}`)
      group = groupOf(rel)
      if (group !== null) console.log(`start ${group}`)
    }
    await new Promise((resolve) => setTimeout(resolve, behaviour.stepMs ?? 0))
    globalThis.fakeFailFile?.(rel)
    mkdirSync(join(output, dirname(rel)), { recursive: true })
    copyFileSync(join(input, rel), join(output, rel))
    console.log(`fake dereverb: ${rel}`)
    console.log(`progress ${(index + 1) / files.length}`)
  }
  if (group !== null) console.log(`done ${group}`)
}
