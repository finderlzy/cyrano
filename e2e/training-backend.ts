// 数据集与训练联调用的后端：环境直接就绪，计算容器里的 GSV 和各清洗步骤的脚本都换成替身，ffmpeg 也是替身
// （替身按真实脚本的约定切片、识别、产出特征和权重，训练出的“权重”能被替身推理服务装上）。
// 另开一个控制口，让测试能做页面做不了的事：造素材文件、改替身的行为、看替身跑过哪些脚本、取模型权重的位置。
import { createServer } from 'node:http'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { installFake as installAsrFake } from '@cyrano/plugin-asr/testing'
import { makeTone } from '@cyrano/plugin-dataset/testing'
import { installFake as installDereverbFake } from '@cyrano/plugin-dereverb/testing'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, readFakeCalls, updateFakeGsvBehaviour } from '@cyrano/plugin-gsv/testing'
import { installFake as installSeparateFake } from '@cyrano/plugin-separate/testing'
import { installFake as installSliceFake } from '@cyrano/plugin-slice/testing'

const PORT = 3111
const CONTROL = 3112
const root = fileURLToPath(new URL('../.test-output/e2e-training', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
// 每 4 秒切一段；训练每轮 30 毫秒，页面上能看到进度又不用等太久。
installFakeGsv(root, { sliceSeconds: 4, epochMs: 30 })
const compute = await startE2ECompute(root, 'training')
for (const install of [installSeparateFake, installDereverbFake, installSliceFake, installAsrFake]) install(root)

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: PORT,
  webDist: null,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins }),
})
console.log(`[e2e] training backend listening at ${host.url}`)

const fixtures = join(root, 'fixtures')
mkdirSync(fixtures, { recursive: true })
const write = (name: string, data: Buffer | string) => {
  const file = join(fixtures, name)
  writeFileSync(file, data)
  return file
}

const control = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://control')
  res.setHeader('content-type', 'application/json')
  const reply = (body: unknown) => res.end(JSON.stringify(body))
  try {
    if (url.pathname === '/fixtures') {
      return reply({
        // 12 秒，替身切成 3 段，每段 4 秒，正好能当参考音频。
        material: write('第一集.wav', makeTone({ seconds: 12, amplitude: 0.5 })),
        second: write('第二集.wav', makeTone({ seconds: 8, amplitude: 0.5 })),
        video: write('第三集.mkv', 'FAKEMEDIA 20'),
        // 已经切好的干净短音频：导入已清洗好的音频用。
        clipA: write('干净的一句.wav', makeTone({ seconds: 3, amplitude: 0.5 })),
        clipB: write('干净的另一句.wav', makeTone({ seconds: 4, amplitude: 0.5 })),
        // 超过 30 秒：不清洗直接用时会被拒绝。
        long: write('很长的一段.wav', makeTone({ seconds: 35, amplitude: 0.5 })),
      })
    }
    // 改替身的行为，例如识别出的文本。
    if (url.pathname === '/fake' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      updateFakeGsvBehaviour(root, JSON.parse(Buffer.concat(chunks).toString() || '{}'))
      return reply({})
    }
    // 替身跑过的脚本，按先后排列。
    // 加 inputs 参数时，每次运行连同它收到的输入文件名一起给出。
    if (url.pathname === '/calls') {
      const calls = readFakeCalls(root)
      return reply(url.searchParams.has('inputs') ? calls.map((call) => ({ script: call.script, inputs: call.inputs })) : calls.map((call) => call.script))
    }
    if (url.pathname === '/model') {
      const files = host.ctx.get('gsvModel')!.getModel(Number(url.searchParams.get('id')))
      return reply(files ? { gpt: files.gptPath, sovits: files.sovitsPath } : null)
    }
    // 计算容器起过的每个进程：命令行、工作目录、环境变量、模板文件的内容。宿主的用户数据目录一并给出，供测试核对。
    if (url.pathname === '/audit') {
      const audit = (await (await fetch(`${compute.url}/audit`)).json()) as { entries: unknown[] }
      return reply({ entries: audit.entries, dataDir: join(root, 'data'), calls: readFakeCalls(root) })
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
