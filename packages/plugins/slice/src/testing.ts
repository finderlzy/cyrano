// 测试用：给 slice.py 装替身。替身的行为见 testing/fake-slice.mjs。
import { fileURLToPath } from 'node:url'
import { installFakeScript } from '@cyrano/plugin-gsv/testing'

export function installFake(root: string): void {
  installFakeScript(root, 'slice.py', fileURLToPath(new URL('../testing/fake-slice.mjs', import.meta.url)))
}
