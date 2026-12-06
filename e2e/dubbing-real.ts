// 用真实的计算容器、真实的 GSV 和权重验证字幕配音的完成标准：
// 一个工程导入 srt、整批合成（推理服务只启动一次）、导出成片/配音音轨/字幕。
// 不下载任何东西：计算容器先起好，权重和参考音频用本机已有的文件。
//
// 用法：
//   pnpm tsx e2e/dubbing-real.ts --video <视频> --srt <字幕> \
//     --gpt <语言模型权重> --sovits <声学模型权重> \
//     --ref <3 到 10 秒的音频> --ref-text <参考文本> \
//     [--url http://127.0.0.1:3300] [--language zh] [--volume 0.8]
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import type { DubbingDetail, DubbingExport } from '../packages/shared/src/dubbing'
import type { Task as TaskRecord } from '../packages/shared/src/task'

const { values: args } = parseArgs({
  options: {
    video: { type: 'string' },
    srt: { type: 'string' },
    gpt: { type: 'string' },
    sovits: { type: 'string' },
    ref: { type: 'string' },
    'ref-text': { type: 'string' },
    url: { type: 'string', default: 'http://127.0.0.1:3300' },
    language: { type: 'string', default: 'zh' },
    volume: { type: 'string', default: '0.8' },
  },
})
const required = (name: keyof typeof args): string => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const root = join(repoRoot, '.verify', 'dubbing-real')
const computeUrl = args.url!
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
const agent = async (path: string) => (await fetch(`${computeUrl}${path}`)).json() as Promise<any>
const streamDigest = (file: string) =>
  execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim()

console.log('一、计算容器和 GSV 环境')
const health = await agent('/health')
check(health.environments?.gsv?.available, `计算容器 ${computeUrl} 的 GSV 环境可用，显卡：${health.gpu}`)
const starts = async () => {
  const audit = (await agent('/audit')) as { entries: Array<{ kind: string }> }
  return audit.entries.filter((entry) => entry.kind === 'service').length
}

console.log('二、备好角色、参考音频和模型')
const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({ compute: { url: computeUrl, pollMs: 1000 } }),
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
  return { status: response.status, body: data as any, type }
}
const form = (fields: Record<string, string>, files: Record<string, string>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, file] of Object.entries(files)) data.append(key, new Blob([readFileSync(file)]), file.split('/').pop())
  return data
}
async function waitTask(id: number, ms = 3_600_000): Promise<TaskRecord> {
  const deadline = Date.now() + ms
  let last = ''
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as TaskRecord
    const running = task.steps.find((step) => step.status === 'running')
    const line = running ? `${running.name} ${Math.round((running.progress ?? 0) * 100)}%` : task.status
    if (line !== last) {
      console.log(`    任务 ${id}：${line}`)
      last = line
    }
    if (!['queued', 'running'].includes(task.status)) {
      if (task.status !== 'succeeded') console.log(`    任务 ${id} 的错误：${JSON.stringify(task.error)}`)
      return task
    }
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时：${JSON.stringify(task)}`)
    await sleep(1000)
  }
}

const character = (await call('POST', '/api/characters', { name: '真机配音', language: required('language') })).body
check(character.id > 0, `建角色 #${character.id}`)
const reference = (
  await call(
    'POST',
    '/api/gsv/references',
    form({ characterId: String(character.id), text: required('ref-text') }, { file: required('ref') }),
  )
).body
check(reference.id > 0, `登记参考音频：${reference.duration} 秒`)
const model = (
  await call(
    'POST',
    '/api/gsv/models',
    form(
      { characterId: String(character.id), name: '真机模型' },
      { gpt: required('gpt'), sovits: required('sovits') },
    ),
  )
).body
check(model.id > 0, `导入模型 #${model.id}，版本 ${model.version}`)

console.log('三、新建配音工程、导入 srt、整批合成')
const project = (
  await call(
    'POST',
    '/api/dubbings',
    form({ title: '真机配音', characterId: String(character.id), kind: 'subtitle' }, { file: required('video') }),
  )
).body as DubbingDetail
check(project.id > 0 && project.duration > 0, `建工程 #${project.id}：${project.videoName}，${project.duration.toFixed(1)} 秒`)
const patched = await call('PATCH', `/api/dubbings/${project.id}`, { modelId: model.id, referenceId: reference.id })
check(patched.status === 200, '设好工程的默认模型和参考音频')
const imported = await call('POST', `/api/dubbings/${project.id}/import`, form({}, { file: required('srt') }))
check(imported.status === 200 && imported.body.imported > 0, `导入 ${imported.body.imported} 句，跳过 ${imported.body.skipped} 条空字幕`)

// 先停掉可能还开着的推理服务，这样“整批只启动一次”才数得准。
await host.ctx.get('gsv')?.stop()
const before = await starts()
const synth = await call('POST', `/api/dubbings/${project.id}/synthesize`, {})
check(synth.status === 202, `发起整批合成：任务 ${synth.body.taskId}，${synth.body.lineIds.length} 句`)
const synthTask = await waitTask(synth.body.taskId)
check(synthTask.status === 'succeeded', `整批合成成功：${synthTask.steps.map((step) => step.name).join(' → ')}`)
check((await starts()) === before + 1, `整批只启动一次推理服务（${before} → ${before + 1}）`)

const detail = (await call('GET', `/api/dubbings/${project.id}`)).body as DubbingDetail
check(detail.readyLineCount === detail.lineCount, `${detail.readyLineCount}/${detail.lineCount} 句可以导出`)
check(detail.timeline.length === detail.lineCount, `时间轴上有 ${detail.timeline.length} 句`)
for (const line of detail.timeline) {
  const audio = await call('GET', `/api/dubbings/${project.id}/lines/${line.id}/audio`)
  if (audio.status !== 200 || audio.body.subarray(0, 4).toString() !== 'RIFF') throw new Error(`第 ${line.index + 1} 句没有音频`)
}
console.log(`    全部 ${detail.lineCount} 句都有音频`)

console.log('四、导出三个文件')
const exported = await call('POST', `/api/dubbings/${project.id}/exports`, { originalVolume: Number(args.volume) })
check(exported.status === 202, `发起导出：任务 ${exported.body.taskId}`)
const exportTask = await waitTask(exported.body.taskId)
check(exportTask.status === 'succeeded', `导出成功：${exportTask.steps.map((step) => step.name).join(' → ')}`)
const record = (await call('GET', `/api/dubbings/${project.id}/exports/${exported.body.id}`)).body as DubbingExport
check(record.files?.length === 3, '成片、配音音轨、字幕三个文件都在')

const videoFile = join(root, 'out', '成片.mp4')
const audioFile = join(root, 'out', '配音音轨.wav')
const subtitleFile = join(root, 'out', '字幕.srt')
for (const [kind, file] of [['video', videoFile], ['audio', audioFile], ['subtitle', subtitleFile]] as const) {
  const reply = await call('GET', `/api/dubbings/${project.id}/exports/${record.id}/download?kind=${kind}`)
  check(reply.status === 200, `下载 ${kind}：${reply.body.length} 字节`)
  writeFileSync(file, reply.body)
}
check(Math.abs(seconds(videoFile) - detail.duration) < 0.5, `成片 ${seconds(videoFile).toFixed(1)} 秒，和视频一样长`)
check(Math.abs(seconds(audioFile) - detail.duration) < 0.5, `配音音轨 ${seconds(audioFile).toFixed(1)} 秒，和视频一样长`)
check(streamDigest(videoFile) === streamDigest(required('video')), '成片的画面流和原视频完全一样，没有重新编码')
const subtitleCount = (readFileSync(subtitleFile, 'utf8').match(/-->/g) ?? []).length
check(subtitleCount === detail.lineCount, `字幕文件里有 ${subtitleCount} 句`)

console.log(`五、收尾`)
await host.close()
console.log(`全部通过（${passed} 项），输出在 ${join(root, 'out')}`)
