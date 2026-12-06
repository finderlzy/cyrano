// 基础推理联调用的后端：环境直接就绪，GSV 换成替身（合成出的“音频”里写着当时的权重和请求）。
// 另开一个控制口，让测试能做页面做不了的事：
// 造测试用的音频和权重文件、取模型权重的位置、在磁盘上删掉参考音频的文件、查看推理音频目录。
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, writeFakeModel } from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'

const PORT = 3109
const CONTROL = 3110
const root = fileURLToPath(new URL('../.test-output/e2e-inference', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
installFakeGsv(root)
const compute = await startE2ECompute(root, 'inference')

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: PORT,
  webDist: null,
  // 推理服务空闲两秒就停，测试能在页面上看到“停下后再合成会自动重启”。
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins, gsv: { idleMs: 2000 } }),
})
console.log(`[e2e] inference backend listening at ${host.url}`)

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

const control = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://control')
  res.setHeader('content-type', 'application/json')
  const id = Number(url.searchParams.get('id'))
  const reply = (body: unknown) => res.end(JSON.stringify(body))
  try {
    if (url.pathname === '/fixtures') {
      return reply({
        wav5: write('five.wav', makeWav(5)),
        wav6: write('six.wav', makeWav(6)),
        v2Pro: model('v2pro', { version: 'v2Pro' }),
        v2ProPlus: model('v2proplus', { version: 'v2ProPlus' }),
        slow: model('slow', { version: 'v2Pro', loadMs: 3000 }),
      })
    }
    // 模型权重存在哪里，用来核对合成时装着的是不是它。
    if (url.pathname === '/model') {
      const files = host.ctx.get('gsvModel')!.getModel(id)
      return reply(files ? { gpt: files.gptPath, sovits: files.sovitsPath } : null)
    }
    // 在磁盘上删掉参考音频的文件，记录留着：模拟文件被人挪走。
    if (url.pathname === '/remove-reference-file') {
      rmSync(host.ctx.get('gsvModel')!.getReference(id)!.path)
      return reply({})
    }
    // 推理音频目录下的文件。
    if (url.pathname === '/inference-files') {
      const dir = join(root, 'data', 'inferences', String(url.searchParams.get('character')))
      return reply(existsSync(dir) ? readdirSync(dir) : null)
    }
    // 计算容器里推理服务的情况。
    if (url.pathname === '/service') {
      const health = (await (await fetch(`${compute.url}/health`)).json()) as { services: Array<{ name: string; id: string; status: string }> }
      return reply(health.services.find((item) => item.name === 'gsv-tts') ?? null)
    }
    res.statusCode = 404
    reply({})
  } catch (error) {
    res.statusCode = 500
    reply({ error: String(error) })
  }
})
control.listen(CONTROL, '127.0.0.1')

const shutdown = async () => {
  control.close()
  await host.close()
  await compute.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
