// 用真实的计算容器、真实的 GSV 和清洗模型、真实的浏览器验证“计算端与计算容器”的完成标准：
// 一、计算容器单独起来，不挂用户数据卷；首版的整条链在它下面跑通：
//     上传视频素材（宿主用 ffmpeg 转 WAV）→ 清洗（去背景音、去混响、切片、识别，都在清洗环境里）→ 校对
//     → 训练 v2Pro 和 v2ProPlus（特征提取、两段训练都在 GSV 环境里）→ 自动登记 → 登记参考音频 → 角色页试用区合成
// 二、期间交给脚本的参数、工作目录、环境变量和模板文件里没有任何宿主路径；容器里也看不到宿主的用户数据目录
// 三、GSV 环境里没有清洗用的代码、模型和依赖
// 四、推理服务空闲停下后再在页面上合成，能自动重新拉起
// 五、中文里夹英文单词也能合成（英文注音要读 NLTK 的数据，挂进来的环境属于宿主用户，容器里的 root 读它会被拒）
//
// 不下载任何东西。计算容器要先起好：pnpm compute:build && pnpm compute:stage -- ... && pnpm compute:start
// 宿主在本机跑（和 pnpm dev 一样），用户数据放在 .verify/compute-real 下，计算端指向计算容器。
//
// 用法：
//   pnpm tsx e2e/compute-real.ts --refs <一批短音频所在目录> [--url http://127.0.0.1:3300] [--count 30]
//     [--sovits-epochs 4] [--gpt-epochs 4] [--idle 20] [--only-v2pro] [--container cyrano-compute]
//     [--text <日语文本>] [--mixed-text <中英混合文本>]
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { checkEnvironments, checkMounts } from '@cyrano/compute-image/check'
import { loadDefinitions } from '@cyrano/compute-image'
import type { Task } from '../packages/shared/src/task'

const { values: args } = parseArgs({
  options: {
    refs: { type: 'string' },
    url: { type: 'string', default: 'http://127.0.0.1:3300' },
    container: { type: 'string', default: 'cyrano-compute' },
    count: { type: 'string', default: '30' },
    'sovits-epochs': { type: 'string', default: '4' },
    'gpt-epochs': { type: 'string', default: '4' },
    idle: { type: 'string', default: '20' },
    'only-v2pro': { type: 'boolean', default: false },
    text: { type: 'string', default: '先輩、今日は一緒に帰りませんか？ちょっとお話ししたいことがあるんです。' },
    'mixed-text': { type: 'string', default: '今天和gpt聊了一会儿，它说hello world。' },
  },
})
if (!args.refs) throw new Error('缺少参数 --refs')

const WEB_PORT = 5186
const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const root = join(repoRoot, '.verify', 'compute-real')
const computeUrl = args.url!
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, 'out'), { recursive: true })
mkdirSync(join(root, 'fixtures'), { recursive: true })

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

console.log('零、计算容器单独起着，不挂用户数据卷；GSV 环境里没有清洗用的东西')
const health = await agent('/health')
check(health.environments.gsv?.available && health.environments.clean?.available, `计算容器 ${computeUrl} 的 GSV 环境和清洗环境都可用，显卡：${health.gpu}`)
const mounts = checkMounts(args.container!)
for (const mount of mounts.mounts) console.log(`    ${mount.type} ${mount.source} -> ${mount.destination}${mount.readOnly ? '（只读）' : ''}`)
check(mounts.ok, '容器只挂了只读的环境、模型和驱动，以及模型缓存卷，没有用户数据')
for (const report of await checkEnvironments(computeUrl, loadDefinitions())) {
  check(report.ok, `环境 ${report.environment} 检查通过：${JSON.stringify(report.found.modules)}${report.environment === 'gsv' ? '，没有 tools/uvr5、tools/asr、切分工具和清洗模型' : ''}`)
}

// ---- 素材：把一批短音频拼成一集“番剧”，配上黑屏做成视频 ----
const refsDir = args.refs
const clips = readdirSync(refsDir).filter((name) => name.endsWith('.wav')).sort().slice(0, Number(args.count))
const ffmpeg = (...list: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...list])
const silence = join(root, 'fixtures', 'silence.wav')
ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '0.8', silence)
const parts: string[] = []
for (const [index, file] of clips.entries()) {
  const normalized = join(root, 'fixtures', `clip-${index}.wav`)
  ffmpeg('-i', join(refsDir, file), '-ar', '44100', '-ac', '2', normalized)
  parts.push(`file '${normalized}'`, `file '${silence}'`)
}
writeFileSync(join(root, 'fixtures', 'list.txt'), parts.join('\n'))
const episodeAudio = join(root, 'fixtures', 'episode.wav')
ffmpeg('-f', 'concat', '-safe', '0', '-i', join(root, 'fixtures', 'list.txt'), '-c', 'copy', episodeAudio)
const episode = join(root, 'fixtures', '第一集.mp4')
ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=10', '-i', episodeAudio, '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', episode)
console.log(`素材：${clips.length} 段短音频拼成 ${seconds(episode).toFixed(1)} 秒的视频`)

const idleSeconds = Number(args.idle)
const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  // 环境就绪由计算端报告；推理服务空闲一小会儿就停，好验证自动重启。
  definitions: createBuiltinPlugins({ compute: { url: computeUrl, pollMs: 1000 }, gsv: { idleMs: idleSeconds * 1000 } }),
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
    if (!['queued', 'running'].includes(task.status)) {
      if (task.status !== 'succeeded') console.log(`    任务 ${id} 的错误：${JSON.stringify(task.error)}`)
      return task
    }
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时：${JSON.stringify(task)}`)
    await sleep(2000)
  }
}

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

  console.log('一、环境页：就绪由计算端报告')
  await page.goto(web('/environment'))
  const env = (await call('GET', '/api/environment')).body
  check(env.status === 'ready' && env.steps.map((step: { id: string }) => step.id).join() === 'compute', `环境就绪：${env.steps.map((step: { title: string }) => step.title).join('、')}`)

  const character = (await call('POST', '/api/characters', { name: '计算容器', language: 'ja' })).body
  // 角色页：素材、清洗校对、模型、参考音频四步，各步可展开收起。
  const openCharacter = async () => {
    await page.goto(web('/characters'))
    await page.getByTestId(`character-item-${character.id}`).click()
    await page.getByTestId('character-steps').waitFor()
  }
  const openStep = async (id: 'material' | 'clean' | 'model' | 'reference') => {
    const step = page.getByTestId(`step-${id}`)
    await step.waitFor()
    if ((await step.getAttribute('data-expanded')) !== 'true') await page.getByTestId(`step-toggle-${id}`).click()
    for (let i = 0; i < 50 && (await step.getAttribute('data-expanded')) !== 'true'; i++) await sleep(100)
  }
  const expectText = async (testId: string, text: string, timeout = 60_000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      const content = (await page.getByTestId(testId).textContent({ timeout: 2000 }).catch(() => null)) ?? ''
      if (content.includes(text)) return content
      if (Date.now() > deadline) throw new Error(`${testId} 一直没出现“${text}”，现在是：${content}`)
      await sleep(500)
    }
  }
  const latestDataset = async () => (await call('GET', `/api/datasets?characterId=${character.id}`)).body

  console.log('二、页面上上传视频素材（宿主一侧的 ffprobe 量出声音时长）')
  await openCharacter()
  await openStep('material')
  // 数据集随角色一起建好，直接用。
  const dataset = await latestDataset()
  await page.getByTestId('material-upload').setInputFiles(episode)
  await expectText('dataset-summary', '素材 1 份')
  const [material] = (await call('GET', `/api/datasets/${dataset.id}/materials`)).body
  check(Math.abs(material.duration - seconds(episode)) < 0.5, `视频素材登记好：${material.name}，${material.duration.toFixed(1)} 秒`)

  console.log('三、页面上发起清洗：宿主转 WAV，四个步骤在计算容器的清洗环境里跑')
  await openStep('clean')
  await page.getByTestId('step-action-separate').click()
  const { taskId: preprocessTaskId } = await latestDataset()
  const cleaned = await waitTask(preprocessTaskId)
  check(cleaned.status === 'succeeded', `清洗成功：${cleaned.steps.map((step) => step.name).join(' → ')}`)
  await expectText('dataset-summary', '没校对', 30_000)
  const all = (await call('GET', `/api/datasets/${dataset.id}/slices?size=100`)).body
  check(all.total >= 5, `切出 ${all.total} 段`)
  const recognized = all.items.filter((slice: { text: string }) => slice.text.trim())
  check(recognized.length >= all.total * 0.8, `识别出文本的有 ${recognized.length}/${all.total} 段，例如“${recognized[0]?.text}”`)

  console.log('四、校对：剔除文本为空和有质检提示的，页面上确认校对完成；登记一段参考音频')
  const exclude = all.items.filter((slice: { text: string; hints: string[] }) => !slice.text.trim() || slice.hints.length)
  if (exclude.length) await call('PATCH', `/api/datasets/${dataset.id}/slices`, { ids: exclude.map((slice: { id: number }) => slice.id), excluded: true })
  await openCharacter()
  await openStep('clean')
  await page.getByTestId('review-complete').click()
  await expectText('dataset-summary', '0 段没校对')
  const candidate = all.items.find(
    (slice: { duration: number; text: string; id: number }) =>
      slice.duration >= 3.5 && slice.duration <= 9.5 && slice.text.trim() && !exclude.some((item: { id: number }) => item.id === slice.id),
  )
  await openCharacter()
  await openStep('clean')
  await page.getByTestId(`slice-reference-${candidate.id}`).click()
  await page.getByTestId('slices-notice').waitFor()
  const [reference] = (await call('GET', `/api/gsv/references?characterId=${character.id}`)).body
  check(reference?.sliceId === candidate.id, `参考音频登记好：${reference.duration.toFixed(2)} 秒，“${reference.text}”`)

  const train = async (baseModel: 'v2Pro' | 'v2ProPlus') => {
    await openCharacter()
    await openStep('model')
    await page.getByTestId('train-gsv-open').click()
    await page.getByTestId('training-base-model').selectOption(baseModel)
    await page.getByTestId('training-model-name').fill(`容器-${baseModel}`)
    await page.getByTestId('training-params').locator('summary').click()
    await page.getByTestId('training-param-sovitsEpochs').fill(args['sovits-epochs']!)
    await page.getByTestId('training-param-gptEpochs').fill(args['gpt-epochs']!)
    await page.getByTestId('training-submit').click()
    let training
    for (let i = 0; i < 100 && !training; i++) {
      training = (await call('GET', `/api/gsv/trainings?characterId=${character.id}`)).body.find((item: { baseModel: string }) => item.baseModel === baseModel)
      if (!training) await sleep(100)
    }
    const started = Date.now()
    const task = await waitTask(training.taskId)
    check(task.status === 'succeeded', `${baseModel} 训练成功，用时 ${((Date.now() - started) / 60000).toFixed(1)} 分钟：${task.steps.map((step) => step.name).join(' → ')}`)
    let done: { modelId: number | null } | undefined
    for (let i = 0; i < 300 && !done?.modelId; i++) {
      done = (await call('GET', `/api/gsv/trainings/${training.id}`)).body
      if (!done?.modelId) await sleep(100)
    }
    const model = (await call('GET', `/api/gsv/models?characterId=${character.id}`)).body.find((item: { id: number }) => item.id === done?.modelId)
    check(model?.version === baseModel && model.source === 'trained', `自动登记模型 #${model?.id}：版本 ${model?.version}，底模 ${model?.baseModel}`)
    return model as { id: number }
  }

  // 页面上的试用区按角色的语言合成；别的语言（中英混合）页面上选不了，直接调接口。
  const synthesize = async (modelId: number, label: string, language = 'ja', text = args.text!) => {
    const before = (await call('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0]?.id ?? 0
    await openCharacter()
    await openStep('model')
    await page.getByTestId('trial-gsv').waitFor()
    if (language === character.language) {
      await page.getByTestId('trial-model').selectOption(String(modelId))
      // 只有一条参考音频时没有下拉框，直接用它。
      if (await page.getByTestId('trial-reference').count()) await page.getByTestId('trial-reference').selectOption(String(reference.id))
      await page.getByTestId('trial-text').fill(text)
      await page.getByTestId('trial-submit').click()
    } else {
      const posted = await call('POST', '/api/gsv/inferences', { characterId: character.id, modelId, referenceId: reference.id, text, language })
      if (posted.status >= 300) throw new Error(`合成请求没被接受：${JSON.stringify(posted.body)}`)
    }
    let record
    for (let i = 0; i < 100 && !record; i++) {
      const latest = (await call('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0]
      if (latest && latest.id !== before) record = latest
      else await sleep(100)
    }
    const started = Date.now()
    const task = await waitTask(record.taskId, 600_000)
    check(task.status === 'succeeded', `合成成功，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`)
    if (language === character.language) await page.getByTestId('inference-result-audio').waitFor()
    const audio = await call('GET', `/api/gsv/inferences/${record.id}/audio`)
    const file = join(root, 'out', `${label}.wav`)
    writeFileSync(file, audio.body)
    const duration = seconds(file)
    check(audio.body.subarray(0, 4).toString() === 'RIFF' && duration > 1, `页面上合成出 ${duration.toFixed(2)} 秒的声音，存在 ${file}`)
  }

  console.log('五、v2Pro：页面上训练 → 自动登记 → 试用区合成')
  const pro = await train('v2Pro')
  await synthesize(pro.id, '容器-v2Pro')
  console.log('    中文里夹英文单词')
  await synthesize(pro.id, '容器-v2Pro-中英混合', 'zh', args['mixed-text']!)
  if (!args['only-v2pro']) {
    console.log('六、v2ProPlus：同一份数据集换底模再训一次 → 自动登记 → 合成')
    const plus = await train('v2ProPlus')
    await synthesize(plus.id, '容器-v2ProPlus')
  }

  console.log(`七、推理服务空闲 ${idleSeconds} 秒自动停下，再在页面上合成能自动重新拉起`)
  const service = () => agent('/health').then((body) => body.services.find((item: { name: string }) => item.name === 'gsv-tts'))
  const before = await service()
  check(before?.status === 'running', `推理服务在计算容器里跑着（${before?.id}）`)
  const deadline = Date.now() + (idleSeconds + 30) * 1000
  while ((await service())?.status !== 'stopped' && Date.now() < deadline) await sleep(1000)
  check((await service())?.status === 'stopped', '空闲到时推理服务停下了')
  // 计算端每秒问一次计算容器，稍等它察觉。
  let shown = ''
  for (let i = 0; i < 10 && shown !== 'stopped'; i++) {
    shown = (await call('GET', '/api/environment')).body.gsv.status
    if (shown !== 'stopped') await sleep(500)
  }
  check(shown === 'stopped', `环境页上推理服务的状态跟着变成：${shown}`)
  await synthesize(pro.id, '容器-v2Pro-重启后')
  const after = await service()
  check(after?.status === 'running' && after.id !== before.id, `推理服务自动重新拉起（${after?.id}）`)
  await browser.close()
} finally {
  stopVite()
}

console.log('八、交给脚本的东西里没有宿主路径；容器里看不到宿主的用户数据')
const audit = (await agent('/audit')).entries as Array<{ kind: string; argv?: string[]; cwd?: string; vars?: Record<string, string>; text?: string }>
const runs = audit.filter((entry) => entry.kind !== 'template')
console.log(`    计算容器一共起过 ${runs.length} 个进程，替换过 ${audit.length - runs.length} 个模板文件`)
const text = JSON.stringify(audit)
for (const hostPath of [root, repoRoot, homedir(), '/run/media']) check(!text.includes(hostPath), `检查记录里没有宿主路径 ${hostPath}`)
check(
  runs.every((entry) => entry.cwd!.startsWith('/var/cyrano/') || entry.cwd!.startsWith('/opt/cyrano/')),
  `每个进程的工作目录都在计算容器里：${[...new Set(runs.map((entry) => entry.cwd!.split('/').slice(0, 4).join('/')))].join('、')}`,
)
let visible = true
try {
  execFileSync('docker', ['exec', args.container!, 'ls', join(root, 'data')], { stdio: 'ignore' })
} catch {
  visible = false
}
check(!visible, `容器里没有宿主的用户数据目录 ${join(root, 'data')}`)
await host.close()
console.log(`全部通过（${passed} 项），共用时 ${((Date.now() - startedAt) / 60000).toFixed(1)} 分钟`)
