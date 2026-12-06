// 测试用：给 asr.py 装替身。替身的行为见 testing/fake-asr.mjs。
import { fileURLToPath } from 'node:url'
import { installFakeScript } from '@cyrano/plugin-gsv/testing'

export function installFake(root: string): void {
  installFakeScript(root, 'asr.py', fileURLToPath(new URL('../testing/fake-asr.mjs', import.meta.url)))
}
