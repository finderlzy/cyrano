// 编排文件里某个服务用的镜像名：本机打好的镜像顺手打上这个名字，docker compose up 就直接用它，不再去拉。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const composeFile = fileURLToPath(new URL('../../../compose.yaml', import.meta.url))

/** 从编排文件的文字里找某个服务的 image；找不到就报错，免得打出来的镜像名对不上。 */
export function composeImage(service: string, text = readFileSync(composeFile, 'utf8')): string {
  const block = new RegExp(`^  ${service}:\\n((?:    .*\\n|\\s*\\n)*)`, 'm').exec(text)?.[1]
  const image = block && /^    image:\s*(\S+)\s*$/m.exec(block)?.[1]
  if (!image) throw new Error(`编排文件里找不到 ${service} 的 image`)
  return image
}
