// 字幕配音联调用的后端：环境直接就绪，计算容器和 GSV 是替身，ffmpeg 用真的（混音和导出要真文件）。
// 替身合成出 2 秒能播放的 WAV；控制口造视频、srt、参考音频和模型，给出推理服务启动过几次，
// 还能改替身的行为（让合成出错）、把某个工程存着的视频弄坏（让导出出错）。
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, updateFakeGsvBehaviour, writeFakeModel } from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'

const PORT = 3113
const CONTROL = 3114
const root = fileURLToPath(new URL('../.test-output/e2e-dubbing', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
installFakeGsv(root, { ttsWav: true, ttsSeconds: 2 })
const compute = await startE2ECompute(root, 'dubbing')

const fixtures = join(root, 'fixtures')
mkdirSync(fixtures, { recursive: true })
const video = join(fixtures, '第一集.mp4')
execFileSync('ffmpeg', [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=30',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=30',
  '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
  video,
])
const srt = join(fixtures, '第一集.srt')
writeFileSync(srt, `1
00:00:00,000 --> 00:00:01,000
第一句

2
00:00:01,500 --> 00:00:02,500
第二句

3
00:00:05,000 --> 00:00:06,000
第三句
`)
const reference = join(fixtures, '参考.wav')
writeFileSync(reference, makeWav(5))
const model = writeFakeModel(join(fixtures, '模型'), '示例模型')

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: PORT,
  webDist: null,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins, media: undefined }),
})
console.log(`[e2e] dubbing backend listening at ${host.url}`)

const control = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://control')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/fixtures') {
      res.end(JSON.stringify({ video, srt, reference, model }))
      return
    }
    // 改替身的行为，例如让推理服务回显存不够。
    if (url.pathname === '/fake' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      updateFakeGsvBehaviour(root, JSON.parse(Buffer.concat(chunks).toString() || '{}'))
      res.end('{}')
      return
    }
    // 把某个工程存着的视频换成一段不是视频的内容，导出时 ffmpeg 读不了它。
    if (url.pathname === '/corrupt-video') {
      const dir = join(root, 'data', 'dubbings', String(url.searchParams.get('id')))
      const file = readdirSync(dir).find((name) => /\.(mp4|mkv|mov|avi|webm)$/i.test(name))
      if (!file) throw new Error(`工程目录里没有视频：${dir}`)
      writeFileSync(join(dir, file), 'this is not a video')
      res.end(JSON.stringify({ file }))
      return
    }
    if (url.pathname === '/service-starts') {
      const audit = (await (await fetch(`${compute.url}/audit`)).json()) as { entries: Array<{ kind: string }> }
      res.end(JSON.stringify({ count: audit.entries.filter((entry) => entry.kind === 'service').length }))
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
