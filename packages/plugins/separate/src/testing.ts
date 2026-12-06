// 测试用：给 separate.py 装替身。替身的行为见 testing/fake-separate.mjs。
import { fileURLToPath } from 'node:url'
import { installFakeScript } from '@cyrano/plugin-gsv/testing'

export function installFake(root: string): void {
  installFakeScript(root, 'separate.py', fileURLToPath(new URL('../testing/fake-separate.mjs', import.meta.url)))
}
