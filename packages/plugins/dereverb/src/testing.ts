// 测试用：给 dereverb.py 装替身。替身的行为见 testing/fake-dereverb.mjs。
import { fileURLToPath } from 'node:url'
import { installFakeScript } from '@cyrano/plugin-gsv/testing'

export function installFake(root: string): void {
  installFakeScript(root, 'dereverb.py', fileURLToPath(new URL('../testing/fake-dereverb.mjs', import.meta.url)))
}
