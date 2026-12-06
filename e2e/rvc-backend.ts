// RVC 引擎联调用的后端：环境直接就绪，计算容器里的 RVC 和清洗脚本都换成替身
// （替身按真实脚本的约定读清单、产出权重和索引、把输入原样当输出，所以输出时长等于输入）。
// 设了 CYRANO_E2E_COMPUTE=docker 时计算容器用镜像单独起，宿主的用户数据目录不挂进去。
// 另开一个控制口，让测试做页面做不了的事：造素材和模型文件、看计算容器跑过哪些进程。
import { createServer } from 'node:http'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { makeTone } from '@cyrano/plugin-dataset/testing'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv } from '@cyrano/plugin-gsv/testing'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'
import { installFake as installSliceFake } from '@cyrano/plugin-slice/testing'

const PORT = Number(process.env.CYRANO_E2E_PORT ?? 3115)
const CONTROL = 3116
const root = fileURLToPath(new URL('../.test-output/e2e-rvc', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
// 每 4 秒切一段，12 秒的素材切成 3 段。
installFakeGsv(root, { sliceSeconds: 4 })
installFakeRvc(root)
installSliceFake(root)
const compute = await startE2ECompute(root, 'rvc')

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: PORT,
  webDist: null,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins }).map((item) =>
    // 只留切片这一步清洗：RVC 不要求识别文本，也不用去背景音。
    ['separate', 'dereverb', 'asr'].includes(item.manifest.name)
      ? { ...item, manifest: { ...item.manifest, defaultEnabled: false } }
      : item,
  ),
})
console.log(`[e2e] rvc backend listening at ${host.url}`)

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
        material: write('角色素材.wav', makeTone({ seconds: 12, amplitude: 0.5 })),
        input: write('要变声的录音.wav', makeTone({ seconds: 3, amplitude: 0.3 })),
        // 110 Hz 的低音，比角色素材（220 Hz）低一个八度，用来看建议变调。
        lowInput: write('低音录音.wav', makeTone({ seconds: 3, amplitude: 0.3, frequency: 110 })),
        // 替身的检查脚本按内容判断采样率和版本。
        model: write('外部模型.pth', 'RVC-40K-v2 external'),
        index: write('外部模型.index', 'RVC-INDEX'),
        unsupported: write('32k 模型.pth', 'RVC-32K-v2 external'),
        // 已经切好的干净短音频：导入已清洗好的音频用。
        clipA: write('干净的一句.wav', makeTone({ seconds: 3, amplitude: 0.5 })),
        clipB: write('干净的另一句.wav', makeTone({ seconds: 4, amplitude: 0.5 })),
      })
    }
    if (url.pathname === '/model') {
      const files = host.ctx.get('rvcModel')!.files(Number(url.searchParams.get('id')))
      return reply(files ?? null)
    }
    // 计算容器起过的每个进程，连同宿主的用户数据目录，供测试核对脚本拿不到宿主路径。
    if (url.pathname === '/audit') {
      const audit = (await (await fetch(`${compute.url}/audit`)).json()) as { entries: unknown[] }
      return reply({ entries: audit.entries, dataDir: join(root, 'data') })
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
