// asr.py 的替身：参数与真脚本相同，按路径排序后依次给出文本。
// fake-gsv.json 里有 asrTexts 就按顺序取，否则是“第 N 句 + 引擎名”，测试据此核对选了哪个识别模型。
// 带 --segments（配音识别）时每个文件给出分句：asrSegments 里设了就用它，否则是三句固定的。
// 输入带子目录时键写成“子目录/文件名”，和真脚本一样。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const defaultSegments = [
  { start: 0, end: 1, text: '识别的第一句' },
  { start: 1.5, end: 2.5, text: '识别的第二句' },
  { start: 3, end: 4, text: '识别的第三句' },
]

export default async function asr(args) {
  const option = (name) => args[args.indexOf(name) + 1]
  const behaviour = JSON.parse(readFileSync(join(process.env.CYRANO_FAKE_GSV, 'fake-gsv.json'), 'utf8'))
  const input = option('--input')
  const engine = option('--engine')
  const segments = args.includes('--segments')
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(relative(input, full).replaceAll('\\', '/'))
    }
  }
  walk(input)
  files.sort()
  const texts = {}
  for (const [index, name] of files.entries()) {
    await new Promise((resolve) => setTimeout(resolve, behaviour.stepMs ?? 0))
    if (segments) {
      if (behaviour.asrFail) throw new Error('fake asr failed')
      texts[name] = behaviour.asrSegments ?? defaultSegments
    } else {
      texts[name] = behaviour.asrTexts?.[index] ?? `第${index + 1}句${engine}`
    }
    console.log(`progress ${(index + 1) / files.length}`)
  }
  writeFileSync(option('--output'), JSON.stringify(texts))
}
