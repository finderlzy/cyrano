// 配音页重做的真机验证：真实的计算容器和真实的 GSV 权重，不下载任何东西。
// 一、一段视频加字幕：整批生成，改几句文字、换一句的参考音频、静音一句（都不自动补），一键只重新生成改动的几句，导出成片。
// 二、一篇文稿：按句拆开、真实 TTS 一句接一句排好，导出音频和字幕。
// 三、一段音频：真实识别出台词，默认出声方式改成 TTS（本机没有 RVC 的角色模型），生成后导出音频和字幕。
//
// 用法：
//   pnpm tsx e2e/dubbing-page-real.ts --gpt <.ckpt> --sovits <.pth> --ref <参考音频> --ref-text <参考文本> --ref2 <另一条参考音频> --ref2-text <文本> \
//     --speech <一段真人念的音频，识别用> [--language ja] [--url http://127.0.0.1:3300]
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import type { DubbingDetail, DubbingLine, DubbingExport, Task } from '../packages/shared/src'

const { values: args } = parseArgs({
  options: {
    gpt: { type: 'string' },
    sovits: { type: 'string' },
    ref: { type: 'string' },
    'ref-text': { type: 'string' },
    ref2: { type: 'string' },
    'ref2-text': { type: 'string' },
    speech: { type: 'string' },
    url: { type: 'string', default: 'http://127.0.0.1:3300' },
    language: { type: 'string', default: 'ja' },
  },
})
const need = (name: keyof typeof args): string => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const root = join(repoRoot, '.verify', 'dubbing-page-real')
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, 'out'), { recursive: true })

let passed = 0
function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`未通过：${message}`)
  passed++
  console.log(`  [通过] ${message}`)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const seconds = (file: string) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }))
const digest = (file: string) =>
  execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim()

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({ compute: { url: args.url!, pollMs: 1000 } }),
})
async function call(method: string, path: string, body?: unknown) {
  const isForm = body instanceof FormData
  const response = await fetch(`${host.url}${path}`, {
    method,
    headers: body === undefined || isForm ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any }
}
const form = (fields: Record<string, string>, files: Record<string, string>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, file] of Object.entries(files)) data.append(key, new Blob([readFileSync(file)]), file.split('/').pop())
  return data
}
async function waitTask(id: number): Promise<Task> {
  const deadline = Date.now() + 3_600_000
  let last = ''
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    const step = task.steps.find((item) => item.status === 'running')
    const line = step ? `${step.name} ${step.completed ?? ''}${step.total ? `/${step.total}` : ''}` : task.status
    if (line !== last) {
      console.log(`    任务 ${id}：${line}`)
      last = line
    }
    if (!['queued', 'running'].includes(task.status)) {
      if (task.status !== 'succeeded') console.log(`    错误：${JSON.stringify(task.error)}`)
      return task
    }
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时`)
    await sleep(1000)
  }
}
const allLines = async (id: number) =>
  (await call('GET', `/api/dubbings/${id}/lines?page=1&size=100`)).body.items as DubbingLine[]

console.log('一、角色、两条参考音频、模型')
const character = (await call('POST', '/api/characters', { name: '真机', language: args.language })).body
const reference = (await call('POST', '/api/gsv/references', form({ characterId: String(character.id), text: need('ref-text') }, { file: need('ref') }))).body
const reference2 = (await call('POST', '/api/gsv/references', form({ characterId: String(character.id), text: need('ref2-text') }, { file: need('ref2') }))).body
const model = (await call('POST', '/api/gsv/models', form({ characterId: String(character.id), name: '真机模型' }, { gpt: need('gpt'), sovits: need('sovits') }))).body
check(reference.id > 0 && reference2.id > 0 && model.id > 0, `角色 #${character.id}、模型 #${model.id}（${model.version}）、参考音频 #${reference.id} 和 #${reference2.id}`)
const materials = (await call('GET', '/api/dubbings/materials')).body as Array<{ material: string; available: boolean }>
check(materials.every((item) => item.available) && materials.length === 4, '四种材料都可用')

console.log('二、视频加字幕：十二句，改几句只重新生成这几句，导出成片')
const video = join(root, '十二句.mp4')
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=60', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=60', '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video])
const texts = ['こんにちは。', 'いい天気ですね。', '今日はどこへ行きますか。', '少し歩きましょう。', 'お茶を飲みませんか。', 'ありがとうございます。', 'また明日会いましょう。', 'それはよかったです。', '気をつけてくださいね。', 'もう一度言ってください。', '大丈夫ですよ。', 'さようなら。']
const stamp = (second: number) => `00:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')},000`
const srt = join(root, '十二句.srt')
writeFileSync(srt, texts.map((text, index) => `${index + 1}\n${stamp(index * 5)} --> ${stamp(index * 5 + 4)}\n${text}\n`).join('\n'))
const created = await call('POST', '/api/dubbings', form({ title: '十二句', characterId: String(character.id), material: 'video-subtitle' }, { file: video, subtitle: srt }))
check(created.status === 201 && created.body.lineCount === 12, `建工程，导入 12 句，默认出声方式 ${created.body.defaultVoiceLabel}`)
const id = created.body.id as number
check(created.body.modelId === model.id && created.body.referenceId === reference2.id, '默认模型取角色的模型，参考音频取最新的一条')
const first = await call('POST', `/api/dubbings/${id}/regenerate`)
check(first.status === 202 && first.body.count === 12, '生成所有需要重新生成的：12 句')
check((await waitTask(first.body.taskId)).status === 'succeeded', '整批生成成功')
let lines = await allLines(id)
check(lines.every((line) => line.state === 'ready' && line.versionCount === 1), '12 句都已生成、各有一版')

const edits: Array<[number, Record<string, unknown>]> = [
  [2, { text: '今日はどこかへ行きませんか。', regenerate: false }],
  [7, { text: 'それはとてもよかったです。', regenerate: false }],
  [4, { referenceId: reference.id, regenerate: false }],
  [10, { voice: 'silent', regenerate: false }],
]
for (const [index, body] of edits) check((await call('PATCH', `/api/dubbings/${id}/lines/${lines[index]!.id}`, body)).status === 200, `改第 ${index + 1} 句：${Object.keys(body)[0]}`)
check((await call('GET', `/api/dubbings/${id}`)).body.regenerateCount === 3, '需要重新生成的有 3 句（静音的不算）')
const second = await call('POST', `/api/dubbings/${id}/regenerate`)
check(second.body.count === 3 && JSON.stringify(second.body.lineIds) === JSON.stringify([lines[2]!.id, lines[4]!.id, lines[7]!.id]), '只重新生成改动的那 3 句')
check((await waitTask(second.body.taskId)).status === 'succeeded', '重新生成成功')
lines = await allLines(id)
check(lines.filter((line) => line.versionCount === 2).length === 3 && lines.filter((line) => line.versionCount === 1).length === 9, '只有这 3 句多了一版，别的 9 句没动')
const exported = await call('POST', `/api/dubbings/${id}/exports`, { originalVolume: 0 })
check(exported.status === 202, '发起导出')
check((await waitTask(exported.body.taskId)).status === 'succeeded', '导出成功')
const record = (await call('GET', `/api/dubbings/${id}/exports/${exported.body.id}`)).body as DubbingExport
const out = join(root, 'out', '成片.mp4')
writeFileSync(out, (await call('GET', `/api/dubbings/${id}/exports/${record.id}/download?kind=video`)).body)
check(record.files?.length === 3 && Math.abs(seconds(out) - 60) < 0.5, `成片 ${seconds(out).toFixed(1)} 秒，三个文件都在`)
check(digest(out) === digest(video), '成片的画面流和原视频完全一样')

console.log('三、文稿：真实 TTS 一句接一句排好，导出音频和字幕')
const script = await call('POST', '/api/dubbings', form({ title: '文稿', characterId: String(character.id), material: 'script', text: 'こんにちは。今日はいい天気ですね。散歩に行きましょう。', language: 'ja' }, {}))
check(script.status === 201 && script.body.lineCount === 3, '文稿拆成 3 句')
const scriptRegen = await call('POST', `/api/dubbings/${script.body.id}/regenerate`)
check((await waitTask(scriptRegen.body.taskId)).status === 'succeeded', '真实 TTS 生成成功')
const scriptLines = await allLines(script.body.id)
check(scriptLines.every((line, index) => !line.estimated && (index === 0 ? line.start === 0 : Math.abs(line.start - (scriptLines[index - 1]!.end + 0.3)) < 0.01)), `三句依次排好：${scriptLines.map((line) => `${line.start.toFixed(2)}-${line.end.toFixed(2)}`).join('、')}`)
const scriptExport = await call('POST', `/api/dubbings/${script.body.id}/exports`, {})
check((await waitTask(scriptExport.body.taskId)).status === 'succeeded', '导出音频和字幕成功')
const scriptRecord = (await call('GET', `/api/dubbings/${script.body.id}/exports/${scriptExport.body.id}`)).body as DubbingExport
check(scriptRecord.files?.map((file) => file.kind).join() === 'audio,subtitle', '只有音频和字幕，没有成片')
const scriptAudio = join(root, 'out', '文稿.wav')
writeFileSync(scriptAudio, (await call('GET', `/api/dubbings/${script.body.id}/exports/${scriptRecord.id}/download?kind=audio`)).body)
const scriptDetail = (await call('GET', `/api/dubbings/${script.body.id}`)).body as DubbingDetail
check(Math.abs(seconds(scriptAudio) - scriptDetail.duration) < 0.5, `音频 ${seconds(scriptAudio).toFixed(1)} 秒，和排下来的总长一样`)

console.log('四、音频：真实识别出台词，TTS 生成，导出音频和字幕')
const speech = await call('POST', '/api/dubbings', form({ title: '录音', characterId: String(character.id), material: 'audio' }, { file: need('speech') }))
check(speech.status === 201 && speech.body.hasVideo === false && speech.body.defaultVoice === 'convert', '音频工程：没有画面，默认变声')
const recognize = await call('POST', `/api/dubbings/${speech.body.id}/recognize`, {})
check(recognize.status === 202, '发起识别')
check((await waitTask(recognize.body.taskId)).status === 'succeeded', '真实识别成功')
const recognized = await allLines(speech.body.id)
check(recognized.length > 0, `识别出 ${recognized.length} 句：${recognized.slice(0, 3).map((line) => line.text).join(' / ')}`)
check((await call('PATCH', `/api/dubbings/${speech.body.id}`, { defaultVoice: 'tts' })).status === 200, '本机没有变声的角色模型，默认出声方式改成 TTS')
const speechRegen = await call('POST', `/api/dubbings/${speech.body.id}/regenerate`)
check(speechRegen.status === 202, `生成 ${speechRegen.body.count} 句`)
check((await waitTask(speechRegen.body.taskId)).status === 'succeeded', '生成成功')
const speechExport = await call('POST', `/api/dubbings/${speech.body.id}/exports`, { allowIncomplete: true })
check((await waitTask(speechExport.body.taskId)).status === 'succeeded', '导出音频和字幕成功')
const speechRecord = (await call('GET', `/api/dubbings/${speech.body.id}/exports/${speechExport.body.id}`)).body as DubbingExport
check(speechRecord.files?.map((file) => file.kind).join() === 'audio,subtitle', '只有音频和字幕')
const subtitle = (await call('GET', `/api/dubbings/${speech.body.id}/exports/${speechRecord.id}/download?kind=subtitle`)).body.toString()
check((subtitle.match(/-->/g) ?? []).length === recognized.length, `字幕 ${recognized.length} 句`)

await host.close()
console.log(`全部通过（${passed} 项），输出在 ${join(root, 'out')}`)
