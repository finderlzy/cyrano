// 替身 check_model.py：按文件内容报采样率和版本；内容不像 RVC 权重时和真脚本一样报错退出。
import { readFileSync } from 'node:fs'

export default function ([file]) {
  const content = readFileSync(file, 'utf8')
  if (!content.startsWith('RVC-')) {
    console.log(JSON.stringify({ ok: false, error: 'model configuration is missing' }))
    throw new Error('model configuration is missing')
  }
  console.log(JSON.stringify({
    ok: true,
    result: content.includes('RVC-40K-v2')
      ? { sampleRate: 40000, version: 2 }
      : { sampleRate: 32000, version: 2 },
  }))
}
