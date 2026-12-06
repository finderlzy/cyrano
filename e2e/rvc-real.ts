// RVC 真机验证：真实的计算容器（pnpm compute:start 起的，RVC 环境就绪）、真实的角色录音。
// 一批角色短音频登记为数据集切片 → 训练少量轮数 → 用训练出的模型给一段录音变声 →
// 把训练出的权重和索引当外部模型导入再变声；可另拼一段长音频，验证分块变声的显存不随时长增长。
// 每次变声都核对输出时长与输入一致、不是静音，并记下训练用时、显存峰值、变声速度。
// 变调：训练模型记下音高中位数；同一段输入分别用 0 和 +12 变声，量输出的音高中位数，应差约一个八度；不填变调时记录里的建议值要和公式一致。
//
// 用法：
//   pnpm tsx e2e/rvc-real.ts --refs <角色短音频目录> --audio <要变声的录音> \
//     [--count 40] [--epochs 2] [--batch-size 4] [--pitch-method rmvpe] [--long-minutes 0]
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createBuiltinPlugins, createHost, type PluginDefinition } from '@cyrano/host'
import { computePlaceholders } from '../packages/shared/src/compute'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import type { Task } from '../packages/shared/src/task'
import type { PreprocessStepContext, PreprocessStepProvider } from '../packages/shared/src/dataset'

const { values } = parseArgs({
  options: {
    compute: { type: 'string', default: 'http://127.0.0.1:3300' },
    refs: { type: 'string' },
    count: { type: 'string', default: '40' },
    audio: { type: 'string' },
    epochs: { type: 'string', default: '2' },
    'batch-size': { type: 'string', default: '4' },
    'pitch-method': { type: 'string', default: 'rmvpe' },
    'long-minutes': { type: 'string', default: '0' },
  },
})
if (!values.refs) throw new Error('缺少参数 --refs <角色短音频目录>')
if (!values.audio) throw new Error('缺少参数 --audio <要变声的录音>')
const refsDir = resolve(values.refs)
const audioPath = resolve(values.audio)
if (!existsSync(audioPath)) throw new Error(`录音不存在：${audioPath}`)
const clips = readdirSync(refsDir).filter((name) => name.toLowerCase().endsWith('.wav')).sort().slice(0, Number(values.count))
if (!clips.length) throw new Error(`${refsDir} 里没有 WAV`)
const epochs = Number(values.epochs)
const batchSize = Number(values['batch-size'])
const longMinutes = Number(values['long-minutes'])
if (!Number.isInteger(epochs) || epochs < 1 || epochs > 1000) throw new Error('--epochs 必须是 1 到 1000 之间的整数')
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 32) throw new Error('--batch-size 必须是 1 到 32 之间的整数')
if (!['rmvpe', 'harvest'].includes(values['pitch-method'] ?? '')) throw new Error('--pitch-method 只能是 rmvpe 或 harvest')

const repo = fileURLToPath(new URL('../', import.meta.url))
const root = join(repo, '.verify', 'rvc-real')
await rm(root, { recursive: true, force: true })
await mkdir(join(root, 'out'), { recursive: true })

const audioDuration = (file: string) => Number(execFileSync('ffprobe', [
  '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
], { encoding: 'utf8' }).trim())
const gpuMemory = () => Number(execFileSync('nvidia-smi', [
  '--query-gpu=memory.used', '--format=csv,noheader,nounits',
], { encoding: 'utf8' }).trim().split('\n')[0])
const meanVolume = (file: string) => {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], {
    encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error(`音频音量检测失败：${result.stderr}`)
  const match = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(`${result.stdout}\n${result.stderr}`)
  if (!match) throw new Error('无法判断输出音频是否有声音')
  return Number(match[1])
}
const sampleGpuPeak = (peak: { value: number }) => {
  peak.value = Math.max(peak.value, gpuMemory())
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const sourceStep: PreprocessStepProvider = {
  id: 'rvc-real-source',
  title: '登记录音切片',
  description: '把上传的真实录音作为训练切片。',
  order: 10,
  skippable: false,
  async run(context: PreprocessStepContext) {
    const names = (await readdir(context.input)).filter((name) => name.toLowerCase().endsWith('.wav'))
    if (!names.length) throw new Error('上传录音没有转成 WAV')
    for (const name of names) await copyFile(join(context.input, name), join(context.output, name))
    return { texts: Object.fromEntries(names.map((name) => [name, ''])) }
  },
}

const sourcePlugin: PluginDefinition = {
  manifest: {
    name: 'rvc-real-source',
    title: 'RVC 真机录音来源',
    version: '0.0.0',
    description: '真实验证专用：把上传的录音直接作为数据集切片。',
    layer: 'small',
    dependencies: ['dataset'],
    apiPrefixes: [],
    hasClient: false,
    defaultEnabled: true,
  },
  plugin: {
    name: 'rvc-real-source',
    inject: ['dataset'],
    apply(ctx) {
      ctx.dataset.registerStep(sourceStep)
    },
  },
}
const definitions = createBuiltinPlugins({
  compute: { url: values.compute },
  environmentCheck: createReadyCheck(),
}).map((item) => {
  if (!['separate', 'dereverb', 'slice', 'asr'].includes(item.manifest.name)) return item
  return { ...item, manifest: { ...item.manifest, defaultEnabled: false } }
})

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: [...definitions, sourcePlugin],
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
  return { status: response.status, body: data as any, type }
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
const peak = { value: gpuMemory() }
const peakTimer = setInterval(() => {
  try {
    sampleGpuPeak(peak)
  } catch (error) {
    console.error('读取显存失败', error)
  }
}, 500)

try {
  const compute = host.ctx.compute
  await compute.refresh()
  if (!compute.available('rvc')) throw new Error('计算容器的 RVC 环境没有就绪')
  const character = (await call('POST', '/api/characters', { name: 'RVC 真机验证', language: 'zh' })).body
  const dataset = (await call('GET', `/api/datasets?characterId=${character.id}`)).body
  for (const clip of clips) {
    const material = new FormData()
    material.append('file', new Blob([await readFile(join(refsDir, clip))]), clip)
    const reply = await call('POST', `/api/datasets/${dataset.id}/materials`, material)
    if (reply.status !== 201) throw new Error(`素材 ${clip} 上传失败：${JSON.stringify(reply.body)}`)
  }
  console.log(`  ${clips.length} 段角色录音已上传`)
  const prep = await call('POST', `/api/datasets/${dataset.id}/preprocess`, {})
  check(prep.status === 202 && (await waitTask(prep.body.taskId)).status === 'succeeded', '录音整理为数据集切片（未校对、无文本）')
  const afterPrep = (await call('GET', `/api/datasets?characterId=${character.id}`)).body
  check(afterPrep.keptSliceCount > 0, `数据集已有 ${afterPrep.keptSliceCount} 段切片`)

  const trainStarted = Date.now()
  const training = await call('POST', '/api/rvc/trainings', {
    characterId: character.id,
    modelName: 'RVC 真机试训',
    params: { epochs, batchSize, pitchMethod: values['pitch-method'] },
  })
  check(training.status === 202, '训练任务已受理')
  const trainedTask = await waitTask(training.body.taskId)
  if (trainedTask.status !== 'succeeded') throw new Error(`训练失败：${JSON.stringify(trainedTask)}`)
  const trainingSeconds = (Date.now() - trainStarted) / 1000
  const trained = (await call('GET', `/api/rvc/trainings/${training.body.id}`)).body
  const trainedModel = host.ctx.rvcModel.getModel(trained.modelId)
  const trainedFiles = host.ctx.rvcModel.files(trained.modelId)
  if (!trainedModel || !trainedFiles) throw new Error('训练任务成功，但模型文件没有登记')
  console.log(`  训练用时：${trainingSeconds.toFixed(1)} 秒；显存峰值：${peak.value} MiB`)

  const convert = async (modelId: number, label: string, input = audioPath, pitchShift?: number) => {
    const inputDuration = audioDuration(input)
    const before = peak.value
    const started = Date.now()
    const form = new FormData()
    form.append('characterId', String(character.id))
    form.append('modelId', String(modelId))
    form.append('pitchMethod', values['pitch-method'] ?? 'rmvpe')
    if (pitchShift !== undefined) form.append('pitchShift', String(pitchShift))
    form.append('file', new Blob([await readFile(input)]), input.split('/').pop() ?? 'recording.wav')
    peak.value = gpuMemory()
    const reply = await call('POST', '/api/rvc/inferences', form)
    if (reply.status !== 202) throw new Error(`${label} 变声没有受理：${JSON.stringify(reply.body)}`)
    const task = await waitTask(reply.body.taskId)
    if (task.status !== 'succeeded') throw new Error(`${label} 变声失败：${JSON.stringify(task)}`)
    const audio = await call('GET', `/api/rvc/inferences/${reply.body.id}/audio`)
    const path = join(root, 'out', `${label}.wav`)
    await writeFile(path, audio.body)
    const duration = audioDuration(path)
    const seconds = (Date.now() - started) / 1000
    const volume = meanVolume(path)
    check(Math.abs(duration - inputDuration) <= 0.02, `${label} 输出时长与输入相差不超过 0.02 秒`)
    check(volume > -65, `${label} 输出不是静音（均音量 ${volume.toFixed(1)} dB）`)
    sampleGpuPeak(peak)
    console.log(`  ${label}：输入 ${inputDuration.toFixed(2)} 秒，耗时 ${seconds.toFixed(1)} 秒，速度 ${(inputDuration / seconds).toFixed(2)} 倍实时，变声时整卡显存峰值 ${peak.value} MiB`)
    const record = (await call('GET', `/api/rvc/inferences/${reply.body.id}`)).body
    const result = { duration, seconds, volume, path, vram: peak.value, record }
    peak.value = Math.max(before, peak.value)
    return result
  }

  console.log('用新训练的模型变声（不填变调，按建议值）')
  const auto = (await convert(trained.modelId, 'trained')).record
  check(trainedModel.pitchMedian !== null && trainedModel.pitchMedian > 50, `训练模型记下音高中位数 ${trainedModel.pitchMedian?.toFixed(1)} Hz`)
  check(auto.inputPitchMedian > 50, `输入音高中位数 ${auto.inputPitchMedian?.toFixed(1)} Hz`)
  const expected = Math.max(-24, Math.min(24, Math.round(12 * Math.log2(trainedModel.pitchMedian! / auto.inputPitchMedian))))
  check(auto.pitchShiftAuto && auto.suggestedPitchShift === expected && auto.pitchShift === expected, `自动变调 ${auto.pitchShift}，与公式算出的建议值 ${expected} 一致`)

  console.log('变调验证：同一段输入分别用 0 和 +12 变声，输出的音高中位数应差约一个八度')
  const measurePitch = async (file: string) => {
    const manifest = { input: `${computePlaceholders.workspace}/input.audio` }
    return host.ctx.compute.withWorkspace(async (workspace) => {
      await workspace.upload('pitch.py', join(repo, 'packages/plugins/rvc/scripts/pitch.py'))
      await workspace.upload('input.audio', file)
      await workspace.write('pitch.json', JSON.stringify(manifest), { template: true })
      const run = await workspace.run({
        environment: 'rvc',
        script: { path: 'pitch.py' },
        args: [`${computePlaceholders.workspace}/pitch.json`],
        cwd: 'source',
      })
      if (run.code !== 0) throw new Error(`量音高失败：${run.stderr}`)
      return JSON.parse(run.stdout.trim().split('\n').pop()!).result.pitchMedian as number
    })
  }
  const shifted: Record<number, { path: string; record: any; pitch: number }> = {}
  for (const shift of [0, 12, -12]) {
    const done = await convert(trained.modelId, `shift${shift}`, audioPath, shift)
    check(done.record.pitchShift === shift && !done.record.pitchShiftAuto, `记录里留下手填的变调 ${shift}`)
    shifted[shift] = { ...done, pitch: await measurePitch(done.path) }
  }
  const semitonesOf = (shift: number) => 12 * Math.log2(shifted[shift]!.pitch / shifted[0]!.pitch)
  for (const shift of [0, 12, -12]) {
    console.log(`  变调 ${shift}：输出音高中位数 ${shifted[shift]!.pitch.toFixed(1)} Hz，比变调 0 ${semitonesOf(shift).toFixed(2)} 个半音`)
  }
  check(semitonesOf(12) > 8 && semitonesOf(-12) < -8, '变调 +12 和 -12 的输出分别比变调 0 高、低接近一个八度')

  console.log('把训练出的文件作为外部模型重新导入，再变声')
  const importForm = new FormData()
  importForm.append('characterId', String(character.id))
  importForm.append('name', '重新导入的 RVC 模型')
  importForm.append('file', new Blob([await readFile(trainedFiles.weights)]), 'reimported.pth')
  if (trainedFiles.index) importForm.append('index', new Blob([await readFile(trainedFiles.index)]), 'reimported.index')
  const imported = await call('POST', '/api/rvc/models/import', importForm)
  check(imported.status === 201 && imported.body.source === 'imported', `训练模型按外部权重成功导入（${imported.status} ${imported.status === 201 ? '' : JSON.stringify(imported.body).slice(0, 2000)}）`)
  await convert(imported.body.id, 'imported')

  if (longMinutes > 0) {
    console.log(`拼一段 ${longMinutes} 分钟的长音频，验证分块变声`)
    const list = join(root, 'long.txt')
    const lines: string[] = []
    let total = 0
    const durations = clips.map((clip) => audioDuration(join(refsDir, clip)))
    for (let index = 0; total < longMinutes * 60; index = (index + 1) % clips.length) {
      lines.push(`file '${join(refsDir, clips[index]!).replaceAll("'", "'\\''")}'`)
      total += durations[index]!
    }
    await writeFile(list, lines.join('\n'))
    const long = join(root, 'long.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-ac', '1', '-ar', '44100', long])
    await convert(trained.modelId, 'long', long)
  }

  sampleGpuPeak(peak)
  console.log(`完成；训练用时 ${trainingSeconds.toFixed(1)} 秒，显存峰值 ${peak.value} MiB。输出文件：${join(root, 'out')}`)
} catch (error) {
  // 先把原因打出来：关宿主时若有请求没结束会一直等，错误就被吞了。
  console.error(error)
  process.exitCode = 1
} finally {
  clearInterval(peakTimer)
  await Promise.race([host.close(), sleep(10_000)])
}
