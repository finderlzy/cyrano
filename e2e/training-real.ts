// 用真实的 GSV、真实的素材、真实的浏览器验证“数据集与训练”的完成标准：
// 从原始音频训练出模型并自动登记，两种底模各跑通一次；关掉去混响插件后流水线跳过这一步。
// 整条链：上传素材（视频）→ 清洗（去背景音、去混响、切片、语音识别）→ 校对 → 训练 → 自动登记 → 用新模型合成。
// 不下载任何东西：在 .verify/training-real 下建运行目录，env 链接到本机已有的运行环境；
// gsv 是一层链接组成的“影子目录”，内容全部指向本机已有的 GSV，只读不改。
// 识别模型（中文 Paraformer、日语 faster-whisper-large-v3）必须已经在 GSV 的 tools/asr/models 下，缺了直接报错，不拿别的模型顶替。
//
// 用法：
//   pnpm tsx e2e/training-real.ts --gsv <GSV 源码目录> --env <运行环境前缀> --refs <一批短音频所在目录> \
//     [--count 60] [--sovits-epochs 4] [--gpt-epochs 4] [--text <要合成的文本>]
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { processesUnder } from '@cyrano/plugin-gsv/testing'
import type { Task } from '../packages/shared/src/task'

const { values: args } = parseArgs({
  options: {
    gsv: { type: 'string' },
    env: { type: 'string' },
    refs: { type: 'string' },
    count: { type: 'string', default: '60' },
    'sovits-epochs': { type: 'string', default: '4' },
    'gpt-epochs': { type: 'string', default: '4' },
    text: { type: 'string', default: '先輩、今日は一緒に帰りませんか？ちょっとお話ししたいことがあるんです。' },
  },
})
const required = (name: keyof typeof args): string => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}

const WEB_PORT = 5183
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const root = join(repoRoot, '.verify', 'training-real')
const realGsv = realpathSync(required('gsv'))
const gsvDir = join(root, 'gsv')
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, 'out'), { recursive: true })
mkdirSync(join(root, 'fixtures'), { recursive: true })
symlinkSync(realpathSync(required('env')), join(root, 'env'))

let passed = 0
function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`未通过：${message}`)
  passed++
  console.log(`  [通过] ${message}`)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const seconds = (file: string) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }))
const gpuMemory = () =>
  Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8' }).trim().split('\n')[0])

// ---- 影子 GSV 目录：每一项都链接到真实的 GSV，只读不改 ----
function linkAll(from: string, to: string, skip: string[] = []) {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) if (!skip.includes(name)) symlinkSync(join(from, name), join(to, name))
}
linkAll(realGsv, gsvDir, ['tools', 'TEMP'])
mkdirSync(join(gsvDir, 'TEMP'))
linkAll(join(realGsv, 'tools'), join(gsvDir, 'tools'))
const realModels = join(realGsv, 'tools', 'asr', 'models')
const requiredModels = [
  join('faster-whisper-large-v3', 'model.bin'),
  join('speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch', 'model.pt'),
  join('speech_fsmn_vad_zh-cn-16k-common-pytorch', 'model.pt'),
  join('punc_ct-transformer_zh-cn-common-vocab272727-pytorch', 'model.pt'),
]
const missingModels = requiredModels.filter((file) => !existsSync(join(realModels, file)))
if (missingModels.length) throw new Error(`缺识别模型：${missingModels.map((file) => join(realModels, file)).join('、')}`)

// ---- 素材：把一批短音频拼成一集“番剧”，配上黑屏做成视频；另拼一段短的音频 ----
const refsDir = required('refs')
const clips = readdirSync(refsDir).filter((name) => name.endsWith('.wav')).sort().slice(0, Number(args.count))
const ffmpeg = (...list: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...list])
const silence = join(root, 'fixtures', 'silence.wav')
ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '0.8', silence)
function concat(name: string, files: string[]) {
  const list = join(root, 'fixtures', `${name}.txt`)
  const parts: string[] = []
  for (const [index, file] of files.entries()) {
    const normalized = join(root, 'fixtures', `${name}-${index}.wav`)
    ffmpeg('-i', join(refsDir, file), '-ar', '44100', '-ac', '2', normalized)
    parts.push(`file '${normalized}'`, `file '${silence}'`)
  }
  writeFileSync(list, parts.join('\n'))
  const output = join(root, 'fixtures', `${name}.wav`)
  ffmpeg('-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', output)
  return output
}
const episodeAudio = concat('episode', clips)
const episode = join(root, 'fixtures', '第一集.mp4')
ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=10', '-i', episodeAudio, '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', episode)
const short = concat('short', clips.slice(0, 6))
console.log(`素材：${clips.length} 段短音频拼成 ${seconds(episode).toFixed(1)} 秒的视频；另一段 ${seconds(short).toFixed(1)} 秒的音频`)

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck() }),
})

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${host.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any, type }
}
async function waitTask(id: number, ms = 3_600_000): Promise<Task> {
  const deadline = Date.now() + ms
  let last = ''
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    const running = task.steps.find((step) => step.status === 'running')
    const line = running ? `${running.name} ${Math.round((running.progress ?? 0) * 100)}%` : task.status
    if (line !== last) {
      console.log(`    任务 ${id}：${line}`)
      last = line
    }
    if (!['queued', 'running'].includes(task.status)) return task
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时：${JSON.stringify(task)}`)
    await sleep(2000)
  }
}

const character = (await call('POST', '/api/characters', { name: '真实训练', language: 'ja' })).body
const vite = spawn('pnpm', ['--filter', '@cyrano/web', 'dev'], {
  cwd: repoRoot,
  env: { ...process.env, CYRANO_BACKEND_URL: host.url, CYRANO_WEB_PORT: String(WEB_PORT) },
  stdio: 'ignore',
  detached: true,
})
const stopVite = () => {
  try {
    process.kill(-vite.pid!, 'SIGTERM')
  } catch {
    // 已经退出。
  }
}
const web = (path: string) => `http://127.0.0.1:${WEB_PORT}${path}`
const startedAt = Date.now()

try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(web('/')).then((r) => r.ok, () => false)) break
    await sleep(300)
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const openTraining = async () => {
    await page.goto(web('/training'))
    await page.getByTestId('dataset-area').waitFor()
  }
  const latestDataset = async () => (await call('GET', `/api/datasets?characterId=${character.id}`)).body

  console.log('一、页面上上传视频素材（真实的 ffprobe 量出声音时长）')
  await openTraining()
  // 数据集随角色一起建好，直接用。
  const dataset = await latestDataset()
  await page.getByTestId('material-upload').setInputFiles(episode)
  await page.getByTestId('dataset-summary').getByText('素材 1 份').waitFor()
  const [material] = (await call('GET', `/api/datasets/${dataset.id}/materials`)).body
  check(Math.abs(material.duration - seconds(episode)) < 0.5, `视频素材登记好：${material.name}，${material.duration.toFixed(1)} 秒`)

  console.log('二、页面上发起清洗：四个步骤都是真实的模型和脚本')
  await page.getByTestId('step-dereverb').waitFor()
  await page.getByTestId('step-action-separate').click()
  const { taskId: preprocessTaskId } = await latestDataset()
  const cleaned = await waitTask(preprocessTaskId)
  check(cleaned.status === 'succeeded', `清洗成功：${cleaned.steps.map((step) => step.name).join(' → ')}`)
  await page.getByTestId('dataset-summary').getByText('没校对').waitFor({ timeout: 30_000 })
  const all = (await call('GET', `/api/datasets/${dataset.id}/slices?size=100`)).body
  check(all.total >= 10, `切出 ${all.total} 段`)
  const recognized = all.items.filter((slice: { text: string }) => slice.text.trim())
  check(recognized.length >= all.total * 0.8, `语音识别出文本的有 ${recognized.length}/${all.total} 段，例如“${recognized[0]?.text}”`)
  const flagged = all.items.filter((slice: { hints: string[] }) => slice.hints.length)
  console.log(`    有质检提示的：${flagged.map((slice: { index: number; hints: string[] }) => `#${slice.index}(${slice.hints.join(',')})`).join(' ') || '无'}`)

  console.log('三、校对：剔除文本为空和有质检提示的，页面上确认校对完成')
  const exclude = all.items.filter((slice: { text: string; hints: string[] }) => !slice.text.trim() || slice.hints.length)
  if (exclude.length) {
    check((await call('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: exclude.map((slice: { id: number }) => slice.id), excluded: true })).status === 200, `剔除 ${exclude.length} 段`)
  }
  await openTraining()
  await page.getByTestId('review-complete').click()
  await page.getByTestId('dataset-summary').getByText('0 段没校对').waitFor()
  const ready = (await call('GET', `/api/datasets/${dataset.id}`)).body
  check(ready.unreviewedCount === 0, `已校对：留下 ${ready.keptSliceCount} 段，共 ${ready.totalDuration.toFixed(1)} 秒，版本 ${ready.version}`)

  console.log('四、页面上把一段 3 到 10 秒的切片登记为参考音频')
  const candidate = all.items.find(
    (slice: { duration: number; text: string; excluded: boolean; id: number }) =>
      slice.duration >= 3.5 && slice.duration <= 9.5 && slice.text.trim() && !exclude.some((item: { id: number }) => item.id === slice.id),
  )
  await openTraining()
  await page.getByTestId(`slice-reference-${candidate.id}`).click()
  await page.getByTestId('slices-notice').waitFor()
  const [reference] = (await call('GET', `/api/gsv/references?characterId=${character.id}`)).body
  check(reference?.source === 'slice' && reference.sliceId === candidate.id, `参考音频登记好：${reference.duration.toFixed(2)} 秒，“${reference.text}”`)

  const train = async (baseModel: 'v2Pro' | 'v2ProPlus') => {
    await openTraining()
    await page.getByTestId('training-base-model').selectOption(baseModel)
    await page.getByTestId('training-model-name').fill(`真实-${baseModel}`)
    await page.getByTestId('training-params').locator('summary').click()
    await page.getByTestId('training-param-sovitsEpochs').fill(required('sovits-epochs'))
    await page.getByTestId('training-param-gptEpochs').fill(required('gpt-epochs'))
    await page.getByTestId('training-submit').click()
    let training
    for (let i = 0; i < 100 && !training; i++) {
      training = (await call('GET', `/api/gsv/trainings?characterId=${character.id}`)).body.find((item: { baseModel: string }) => item.baseModel === baseModel)
      if (!training) await sleep(100)
    }
    const started = Date.now()
    const task = await waitTask(training.taskId)
    check(task.status === 'succeeded', `${baseModel} 训练成功，用时 ${((Date.now() - started) / 60000).toFixed(1)} 分钟：${task.steps.map((step) => step.name).join(' → ')}`)
    await page.getByTestId(`training-item-model-${training.id}`).waitFor({ timeout: 30_000 })
    const done = (await call('GET', `/api/gsv/trainings/${training.id}`)).body
    const model = (await call('GET', `/api/gsv/models?characterId=${character.id}`)).body.find((item: { id: number }) => item.id === done.modelId)
    check(
      model?.version === baseModel && model.baseModel === baseModel && model.source === 'trained' && model.trainingId === training.id,
      `自动登记模型 #${model?.id}：版本 ${model?.version}，底模 ${model?.baseModel}，来源 ${model?.source}`,
    )
    return { training: done, model }
  }

  const synthesize = async (modelId: number, label: string) => {
    await page.goto(web('/inference'))
    await page.getByTestId('inference-reference-text').waitFor()
    await page.getByTestId('inference-model').selectOption(String(modelId))
    await page.getByTestId('inference-reference').selectOption(String(reference.id))
    await page.getByTestId('inference-language').selectOption('ja')
    await page.getByTestId('inference-text').fill(required('text'))
    const before = (await call('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0]?.id ?? 0
    await page.getByTestId('inference-submit').click()
    let record
    for (let i = 0; i < 100 && !record; i++) {
      const latest = (await call('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0]
      if (latest && latest.id !== before) record = latest
      else await sleep(100)
    }
    await page.getByTestId(`task-status-${record.taskId}`).getByText('成功').waitFor({ timeout: 600_000 })
    await page.getByTestId('inference-result-audio').waitFor()
    const audio = await call('GET', `/api/gsv/inferences/${record.id}/audio`)
    const file = join(root, 'out', `${label}.wav`)
    writeFileSync(file, audio.body)
    const duration = seconds(file)
    check(record.modelId === modelId && audio.body.subarray(0, 4).toString() === 'RIFF' && duration > 1, `页面上用新模型合成出 ${duration.toFixed(2)} 秒的声音，存在 ${file}`)
  }

  console.log('五、v2Pro：页面上发起训练 → 自动登记 → 推理页用新模型合成')
  const pro = await train('v2Pro')
  await synthesize(pro.model.id, '新模型-v2Pro')

  console.log('六、v2ProPlus：同一份数据集换底模再训一次 → 自动登记 → 合成')
  const plus = await train('v2ProPlus')
  await synthesize(plus.model.id, '新模型-v2ProPlus')
  await page.goto(web('/training'))
  await page.getByTestId('training-history').waitFor()
  await page.screenshot({ path: join(root, 'training-page.png'), fullPage: true })

  console.log('七、关掉去混响插件：步骤列表和流水线里都没有这一步')
  await page.goto(web('/plugins'))
  await page.getByTestId('plugin-toggle-dereverb').click()
  await page.getByTestId('plugin-row-dereverb').getByText('已关闭').waitFor()
  await openTraining()
  await page.getByTestId('material-upload').setInputFiles(short)
  await page.getByTestId('dataset-summary').getByText('1 份没清洗').waitFor()
  check((await page.getByTestId('step-dereverb').count()) === 0 && (await page.getByTestId('step-separate').count()) === 1, '页面上的清洗步骤里没有去混响')
  await page.getByTestId('step-action-separate').click()
  const second = await latestDataset()
  const noDereverb = await waitTask(second.taskId)
  const log = (await call('GET', `/api/tasks/${noDereverb.id}/log`)).body.lines.join('\n')
  check(
    noDereverb.status === 'succeeded' && noDereverb.steps.map((step) => step.id).join(',') === 'separate,slice,asr' && !log.includes('去混响'),
    `流水线跳过去混响：${noDereverb.steps.map((step) => step.name).join(' → ')}`,
  )
  await page.goto(web('/plugins'))
  await page.getByTestId('plugin-toggle-dereverb').click()
  await page.getByTestId('plugin-row-dereverb').getByText('运行中').waitFor()
  check(((await call('GET', '/api/preprocess/steps')).body as Array<{ id: string }>).some((step) => step.id === 'dereverb'), '开回去混响插件，步骤又回来了')
  await browser.close()

  console.log('八、删除：训练记录、数据集、角色各自该保留的按接口文档来')
  const proWork = join(root, 'work', 'trainings', String(pro.training.id))
  check(existsSync(proWork), '删除前训练中间产物在')
  check(!readdirSync(proWork).some((name) => name.startsWith('logs_s')), '模型登记后续训存档已清掉（省下几 GB）')
  check((await call('DELETE', `/api/gsv/trainings/${pro.training.id}`)).status === 204 && !existsSync(proWork), '删训练记录：中间产物一起删掉')
  check((await call('GET', `/api/gsv/models?characterId=${character.id}`)).body.length === 2, '已登记的两个模型都还在')
  const plusWork = join(root, 'work', 'trainings', String(plus.training.id))
  check((await call('DELETE', `/api/datasets/${dataset.id}`)).status === 200 && !existsSync(plusWork), '删数据集：素材、切片和训练中间产物一起删掉')
  check((await call('GET', `/api/gsv/trainings/${plus.training.id}`)).status === 200, '训练记录留着')
  check((await call('GET', `/api/gsv/references/${reference.id}/audio`)).status === 200, '从切片登记的参考音频不受影响')
  check((await call('DELETE', `/api/characters/${character.id}`)).status === 204, '删角色')
  check(
    (await call('GET', `/api/gsv/trainings?characterId=${character.id}`)).body.length === 0 && !existsSync(join(root, 'data', 'datasets', String(dataset.id))),
    '角色的训练记录、数据集一起删掉',
  )
} finally {
  stopVite()
}

console.log('九、收尾')
await host.close()
const deadline = Date.now() + 30_000
const leftovers = () => [...processesUnder(root), ...processesUnder(realGsv).filter((item) => item.cwd === realGsv)].filter((item) => item.pid !== process.pid)
while (leftovers().length && Date.now() < deadline) await sleep(200)
check(leftovers().length === 0, '宿主关闭后没有残留进程')
const memory = gpuMemory()
check(memory < 1500, `显存已释放：当前占用 ${memory} MiB`)
for (const entry of readdirSync(gsvDir)) {
  if (!lstatSync(join(gsvDir, entry)).isSymbolicLink() && entry !== 'tools' && entry !== 'TEMP') throw new Error(`影子目录里多出了 ${entry}`)
}
console.log(`全部通过（${passed} 项），共用时 ${((Date.now() - startedAt) / 60000).toFixed(1)} 分钟`)
