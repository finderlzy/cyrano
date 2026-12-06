// 变声配音联调用的后端：环境直接就绪，计算容器里的识别、RVC 和 GSV 都是替身，ffmpeg 用真的（抽音轨、混音和导出要真文件）。
// 识别替身给出三句固定的台词，RVC 替身把音轨原样当变声结果，GSV 替身合成 2 秒能播放的 WAV。
// 控制口造视频、参考音频和模型文件，并数计算容器里变声脚本跑过几次。
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { installFake as installAsrFake } from '@cyrano/plugin-asr/testing'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, readFakeCalls, writeFakeModel } from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'
import { installFakeRvc } from '@cyrano/plugin-rvc/testing'

const PORT = Number(process.env.CYRANO_E2E_PORT ?? 3117)
const CONTROL = 3118
const root = fileURLToPath(new URL('../.test-output/e2e-voice', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
installFakeGsv(root, { ttsWav: true, ttsSeconds: 2 })
installFakeRvc(root)
installAsrFake(root)
const compute = await startE2ECompute(root, 'voice')

const fixtures = join(root, 'fixtures')
mkdirSync(fixtures, { recursive: true })
const video = join(fixtures, '我的录音.mp4')
execFileSync('ffmpeg', [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=12',
  '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100:duration=12',
  '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
  video,
])
// 一段只有声音的音频，给“一段我念的音频”这种材料用。
const audio = join(fixtures, '我的录音.wav')
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=12', audio])
const reference = join(fixtures, '参考.wav')
writeFileSync(reference, makeWav(5))
const gsvModel = writeFakeModel(join(fixtures, 'GSV 模型'), '示例模型')
// 替身认得内容以 RVC-40K-v2 开头的权重。
const rvcModel = join(fixtures, '角色.pth')
writeFileSync(rvcModel, 'RVC-40K-v2')

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: PORT,
  webDist: null,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins, media: undefined }),
})
console.log(`[e2e] voice backend listening at ${host.url}`)

const control = createServer((req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://control')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/fixtures') {
      res.end(JSON.stringify({ video, audio, reference, gsvModel, rvcModel }))
      return
    }
    if (url.pathname === '/convert-calls') {
      res.end(JSON.stringify({ count: readFakeCalls(root).filter((call) => call.script === 'convert.py').length }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  } catch (error) {
    res.statusCode = 500
    res.end(JSON.stringify({ error: String(error) }))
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
