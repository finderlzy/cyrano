// RVC 适配的测试替身：把 testing/ 下的替身脚本放到替身 python 找脚本的目录（和 GSV 替身共用），
// 测试里交给计算端的 check_model.py、train.py、convert.py、pitch.py 就由它们代跑。
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fakeDir = fileURLToPath(new URL('../testing/', import.meta.url))

/** 放好 RVC 的四个替身脚本；root 是测试的运行目录。 */
export function installFakeRvc(root: string): void {
  const target = join(root, 'gsv', 'fake-scripts')
  mkdirSync(target, { recursive: true })
  for (const script of ['check_model.py', 'train.py', 'convert.py', 'pitch.py']) {
    copyFileSync(join(fakeDir, `${script}.mjs`), join(target, `${script}.mjs`))
  }
  copyFileSync(join(fakeDir, 'wav-pitch.mjs'), join(target, 'wav-pitch.mjs'))
}
