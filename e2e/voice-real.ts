// 变声配音真机验证：真实的计算容器（pnpm compute:start 起的，清洗环境和 RVC 环境就绪）、真实的录音视频和 RVC 模型。
// 新建变声配音工程 → 真实识别生成台词 → 导入的 RVC 模型整条音轨变声一次 → 核对每句的音频与台词时间窗等长、不是静音 →
// 一句静音、一句换成 GSV 合成（给了 GSV 模型才做）→ 导出成片，核对三个文件和成片画面直接复制。
// 全程记下识别句数、变声用时、导出用时和显存峰值。
//
// 用法：
//   pnpm tsx e2e/voice-real.ts --video <带自己声音的视频> --rvc-weights <RVC 的 .pth，40k v2> [--rvc-index <.index>] \
//     [--language zh|ja] [--pitch <变调，不填为自动>] \
//     [--gsv-gpt <.ckpt> --gsv-sovits <.pth> --reference <3 到 10 秒的参考音频> --reference-text <参考文本>]
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import type { DubbingDetail, DubbingLine, Task } from '../packages/shared/src'

const { values } = parseArgs({
  options: {
    compute: { type: 'string', default: 'http://127.0.0.1:3300' },
    video: { type: 'string' },
    'rvc-weights': { type: 'string' },
    'rvc-index': { type: 'string' },
    language: { type: 'string', default: 'zh' },
    pitch: { type: 'string' },
    'gsv-gpt': { type: 'string' },
    'gsv-sovits': { type: 'string' },
    reference: { type: 'string' },
    'reference-text': { type: 'string' },
  },
})
if (!values.video) throw new Error('缺少参数 --video <带自己声音的视频>')
if (!values['rvc-weights']) throw new Error('缺少参数 --rvc-weights <RVC 的 .pth>')
if (!['zh', 'ja'].includes(values.language ?? '')) throw new Error('--language 只能是 zh 或 ja')
const video = resolve(values.video)
const rvcWeights = resolve(values['rvc-weights'])
for (const file of [video, rvcWeights]) if (!existsSync(file)) throw new Error(`文件不存在：${file}`)
const pitch = values.pitch === undefined ? null : Number(values.pitch)
if (pitch !== null && !Number.isInteger(pitch)) throw new Error('--pitch 必须是整数（半音）')
const withGsv = Boolean(values['gsv-gpt'] && values['gsv-sovits'] && values.reference && values['reference-text'])

const repo = fileURLToPath(new URL('../', import.meta.url))
const root = join(repo, '.verify', 'voice-real')
await rm(root, { recursive: true, force: true })
await mkdir(join(root, 'out'), { recursive: true })

const gpuMemory = () => Number(execFileSync('nvidia-smi', [
  '--query-gpu=memory.used', '--format=csv,noheader,nounits',
], { encoding: 'utf8' }).trim().split('\n')[0])
const meanVolume = (file: string) => {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' })
  const match = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(`${result.stdout}\n${result.stderr}`)
  if (!match) throw new Error('无法判断音频是否有声音')
  return Number(match[1])
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({ compute: { url: values.compute }, environmentCheck: createReadyCheck() }),
})
const call = async (method: string, path: string, body?: unknown) => {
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
const waitTask = async (id: number, timeoutMs = 3_600_000): Promise<Task> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    const running = task.steps.find((step) => step.status === 'running')
    if (running) console.log(`  ${running.name}${running.progress === null ? '' : ` ${Math.round(running.progress * 100)}%`}`)
    if (task.status !== 'queued' && task.status !== 'running') return task
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时：${JSON.stringify(task)}`)
    await sleep(1000)
  }
}
const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(`未通过：${message}`)
  console.log(`  [通过] ${message}`)
}
const form = async (fields: Record<string, string>, files: Record<string, string>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, file] of Object.entries(files)) data.append(key, new Blob([await readFile(file)]), basename(file))
  return data
}
const peak = { value: gpuMemory() }
const peakTimer = setInterval(() => {
  try {
    peak.value = Math.max(peak.value, gpuMemory())
  } catch {
    // 读不到显存不影响验证
  }
}, 500)
// 分页一次最多 100 条，真机验证的素材句数远小于此。
const lines = async (id: number) =>
  (await call('GET', `/api/dubbings/${id}/lines?page=1&size=100`)).body.items as DubbingLine[]

try {
  const compute = host.ctx.compute
  await compute.refresh()
  for (const environment of ['clean', 'rvc']) {
    if (!compute.available(environment)) throw new Error(`计算容器的 ${environment} 环境没有就绪`)
  }
  const character = (await call('POST', '/api/characters', { name: '变声配音真机验证', language: values.language })).body
  const imported = await call('POST', '/api/rvc/models/import', await form(
    { characterId: String(character.id), name: '外部 RVC 模型' },
    { file: rvcWeights, ...(values['rvc-index'] ? { index: resolve(values['rvc-index']) } : {}) },
  ))
  check(imported.status === 201, 'RVC 模型导入成功')

  const created = await call('POST', '/api/dubbings', await form(
    { title: '变声配音真机验证', characterId: String(character.id), kind: 'voice' },
    { file: video },
  ))
  check(created.status === 201 && created.body.kind === 'voice', '变声配音工程已建')
  const id = created.body.id as number
  const duration = created.body.duration as number

  const recognizeStarted = Date.now()
  const recognize = await call('POST', `/api/dubbings/${id}/recognize`, {})
  check(recognize.status === 202, '识别任务已受理')
  const recognized = await waitTask(recognize.body.taskId)
  if (recognized.status !== 'succeeded') throw new Error(`识别失败：${JSON.stringify(recognized)}`)
  const all = await lines(id)
  check(all.length > 0, `识别出 ${all.length} 句（用时 ${((Date.now() - recognizeStarted) / 1000).toFixed(1)} 秒）`)
  check(all.every((line) => line.start >= 0 && line.end <= duration + 0.01 && line.end > line.start), '每句的时间都在视频范围内')
  check(all.every((line) => line.text.trim()), '每句都有文字')
  for (const line of all.slice(0, 5)) console.log(`    ${line.start.toFixed(2)}-${line.end.toFixed(2)} ${line.text}`)

  await call('PATCH', `/api/dubbings/${id}`, { conversionModelId: imported.body.id, pitchShift: pitch })
  const convertStarted = Date.now()
  const convert = await call('POST', `/api/dubbings/${id}/synthesize`, { source: 'rvc' })
  check(convert.status === 202, '变声任务已受理')
  const converted = await waitTask(convert.body.taskId)
  if (converted.status !== 'succeeded') throw new Error(`变声失败：${JSON.stringify(converted)}`)
  const convertSeconds = (Date.now() - convertStarted) / 1000
  const afterConvert = (await call('GET', `/api/dubbings/${id}`)).body as DubbingDetail
  check(afterConvert.readyLineCount === all.length, `${all.length} 句都变好了（用时 ${convertSeconds.toFixed(1)} 秒，显存峰值 ${peak.value} MiB）`)
  const conversion = afterConvert.conversion
  console.log(`  变调 ${conversion?.pitchShift}，建议 ${conversion?.suggestedPitchShift}，输入音高 ${conversion?.inputPitchMedian}，模型音高 ${conversion?.modelPitchMedian}`)
  check(conversion?.current === true, '变声情况随工程记下')

  for (const [index, line] of (await lines(id)).entries()) {
    const reply = await call('GET', `/api/dubbings/${id}/lines/${line.id}/audio`)
    check(reply.status === 200, `第 ${index + 1} 句取得到音频`)
    const file = join(root, 'out', `line-${index}.wav`)
    await writeFile(file, reply.body as Buffer)
    check(Math.abs((line.audioDuration ?? 0) - (line.end - line.start)) < 0.05, `第 ${index + 1} 句的音频与台词时间窗等长`)
    check(meanVolume(file) > -60, `第 ${index + 1} 句不是静音`)
    if (index >= 2) break
  }

  const [first, second] = await lines(id)
  if (first) {
    const silent = await call('PATCH', `/api/dubbings/${id}/lines/${first.id}`, { voice: 'silent' })
    check(silent.body.line.state === 'silent', '第 1 句设为静音')
  }
  if (withGsv && second) {
    const reference = await call('POST', '/api/gsv/references', await form(
      { characterId: String(character.id), text: values['reference-text']! },
      { file: resolve(values.reference!) },
    ))
    const model = await call('POST', '/api/gsv/models', await form(
      { characterId: String(character.id), name: '外部 GSV 模型' },
      { gpt: resolve(values['gsv-gpt']!), sovits: resolve(values['gsv-sovits']!) },
    ))
    check(reference.status === 201 && model.status === 201, 'GSV 模型和参考音频已登记')
    const toGsv = await call('PATCH', `/api/dubbings/${id}/lines/${second.id}`, {
      voice: 'gsv',
      modelId: model.body.id,
      referenceId: reference.body.id,
    })
    check(toGsv.body.taskId !== null, '第 2 句换成 GSV 合成，自动发起了合成')
    const synthesized = await waitTask(toGsv.body.taskId)
    check(synthesized.status === 'succeeded', 'GSV 合成成功')
    check((await lines(id))[1]?.state === 'ready', '第 2 句可以导出')
  }

  const exportStarted = Date.now()
  const exported = await call('POST', `/api/dubbings/${id}/exports`, { originalVolume: 0 })
  check(exported.status === 202, '导出任务已受理')
  const exportTask = await waitTask(exported.body.taskId)
  if (exportTask.status !== 'succeeded') throw new Error(`导出失败：${JSON.stringify(exportTask)}`)
  console.log(`  导出用时：${((Date.now() - exportStarted) / 1000).toFixed(1)} 秒`)
  const files: Record<string, string> = {}
  for (const kind of ['video', 'audio', 'subtitle']) {
    const reply = await call('GET', `/api/dubbings/${id}/exports/${exported.body.id}/download?kind=${kind}`)
    check(reply.status === 200 && (reply.body as Buffer).length > 0, `${kind} 文件可以下载`)
    files[kind] = join(root, 'out', `export.${kind === 'video' ? 'mp4' : kind === 'audio' ? 'wav' : 'srt'}`)
    await writeFile(files[kind]!, reply.body as Buffer)
  }
  const digest = (file: string) =>
    execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim()
  check(digest(files.video!) === digest(video), '成片画面与原视频一致（只复制，没有重新编码）')
  check(meanVolume(files.audio!) > -60, '配音音轨不是静音')
  console.log(`\n变声配音真机验证通过。输出在 ${join(root, 'out')}`)
} finally {
  clearInterval(peakTimer)
  await host.close()
}
