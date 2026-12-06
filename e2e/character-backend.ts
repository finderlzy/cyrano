// 角色与 GSV 模型联调用的后端：环境直接就绪，GSV 换成替身（权重里写着版本，替身照真实脚本的约定回答）。
// 另开一个控制口，让测试能做页面做不了的事：
// 造测试用的音频和权重文件、查看磁盘上留下了什么、冒充推理去更新“上次使用”、
// 冒充数据集登记一份要连带删除的数据。
// 数据集插件在这一套里换成了冒充的：只登记连带删除的参与者。
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import type { PluginDefinition } from '@cyrano/host'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, writeFakeModel } from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'

const root = fileURLToPath(new URL('../.test-output/e2e-character', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
installFakeGsv(root)
const compute = await startE2ECompute(root, 'character')

// 冒充数据集：只做一件事，登记连带删除的参与者，并把它那份数据记在内存里。
const records = new Map<number, string[]>()
const fakeDataset: PluginDefinition = {
  manifest: {
    name: 'fake-dataset',
    title: '假数据集',
    version: '0.0.0',
    description: '联调用',
    layer: 'feature',
    dependencies: ['character'],
    apiPrefixes: ['/api/fake-dataset'],
    hasClient: false,
    defaultEnabled: true,
  },
  plugin: {
    name: 'fake-dataset',
    inject: ['character'],
    apply(ctx: Context) {
      ctx.character.registerDeletion({
        name: 'fake-dataset',
        async stage(characterId) {
          const saved = records.get(characterId)
          records.delete(characterId)
          return {
            commit() {},
            rollback() {
              if (saved) records.set(characterId, saved)
            },
          }
        },
      })
    },
  },
}

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 3105,
  webDist: null,
  definitions: [...createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins }), fakeDataset],
})
console.log(`[e2e] character backend listening at ${host.url}`)

const fixtures = join(root, 'fixtures')
mkdirSync(fixtures, { recursive: true })
const write = (name: string, data: Buffer) => {
  const file = join(fixtures, name)
  writeFileSync(file, data)
  return file
}
const model = (name: string, options: Parameters<typeof writeFakeModel>[2]) => {
  const files = writeFakeModel(join(fixtures, name), name, options)
  return { gpt: files.gptPath, sovits: files.sovitsPath }
}

// 磁盘上角色目录里的文件，递归列出。
function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  )
}

const control = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://control')
  res.setHeader('content-type', 'application/json')
  const character = Number(url.searchParams.get('character'))
  try {
    if (url.pathname === '/fixtures') {
      res.end(
        JSON.stringify({
          wav5: write('five.wav', makeWav(5)),
          wav12: write('twelve.wav', makeWav(12)),
          wav2: write('two.wav', makeWav(2)),
          // 看着是 WAV、内容是坏的：非 WAV 的格式要靠真实 GSV 环境里的解码库，替身环境里没有，留给真实验证。
          junk: write('junk.wav', Buffer.from('RIFF\0\0\0\0WAVEjunkjunkjunk')),
          v2Pro: model('v2pro', { version: 'v2Pro' }),
          v2ProPlus: model('v2proplus', { version: 'v2ProPlus' }),
          v2: model('v2', { version: 'v2' }),
          mismatch: {
            gpt: model('mismatch-gpt', { version: 'v1' }).gpt,
            sovits: model('mismatch-sovits', { version: 'v2Pro' }).sovits,
          },
        }),
      )
      return
    }
    // 角色目录下现在有多少个文件。
    if (url.pathname === '/files') {
      res.end(JSON.stringify(listFiles(join(root, 'data', 'gsv', String(character)))))
      return
    }
    // 冒充数据集：给这个角色记一份数据，删除角色时应当被连带删掉。
    if (url.pathname === '/seed') {
      records.set(character, ['数据集', '推理记录'])
      res.end('{}')
      return
    }
    if (url.pathname === '/records') {
      res.end(JSON.stringify(records.get(character) ?? []))
      return
    }
    // 冒充推理：更新“上次使用”。
    if (url.pathname === '/last') {
      const used: { modelId?: number; referenceId?: number } = {}
      if (url.searchParams.has('model')) used.modelId = Number(url.searchParams.get('model'))
      if (url.searchParams.has('reference')) used.referenceId = Number(url.searchParams.get('reference'))
      host.ctx.get('gsvModel')!.setLastUsed(character, used)
      res.end('{}')
      return
    }
    res.statusCode = 404
    res.end('{}')
  } catch (error) {
    res.statusCode = 500
    res.end(JSON.stringify({ error: String(error) }))
  }
})
control.listen(3106, '127.0.0.1')

const shutdown = async () => {
  control.close()
  await host.close()
  await compute.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
