// 里程碑 10 的真机验证：用真实的计算容器和真实的浏览器，把清洗、训练、合成、导出各真实弄错一次，
// 在出错的地方看到原因和下一步，“看日志”能打开并有原文。不改代码、不注入替身，错都是真实流程里会出现的：
// 一、清洗：素材里有一份录得全是静音的音频（上传时是合法音频，到清洗时才读出问题；文件本身损坏的在上传时就会被拒，不进清洗）；
// 二、训练：显卡被另一个程序占着（计算容器里另起一个进程占住大部分显存），训练真的申请不到显存；
// 三、合成：模型登记之后，磁盘上的语言模型权重只剩前半截（导入时会读一遍权重，坏的导不进来），配音生成时读不进去；
// 四、导出：配音工程的源视频文件在导出前不见了。
//
// 不下载任何东西。计算容器要先起好：pnpm compute:start
// 宿主在本机跑（和 pnpm dev 一样），用户数据放在 .verify/errors-real 下，计算端指向计算容器。
//
// 用法：
//   pnpm tsx e2e/errors-real.ts --refs <一批短音频（带同名 .txt 文本）所在目录> --gpt <.ckpt> --sovits <.pth> [--url http://127.0.0.1:3300] [--only 3,4]
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import type { Task } from '../packages/shared/src/task'

const { values: args } = parseArgs({
  options: {
    refs: { type: 'string' },
    gpt: { type: 'string' },
    sovits: { type: 'string' },
    url: { type: 'string', default: 'http://127.0.0.1:3300' },
    // 只跑其中几段，例如 --only 3,4；不给就四段都跑。
    only: { type: 'string' },
  },
})
const segments = new Set((args.only ?? '1,2,3,4').split(',').map((item) => item.trim()))
const want = (n: number) => segments.has(String(n))
const need = (name: 'refs' | 'gpt' | 'sovits'): string => {
  const value = args[name]
  if (!value) throw new Error(`缺少参数 --${name}`)
  return value
}

const WEB_PORT = 5188
const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const root = join(repoRoot, '.verify', 'errors-real')
const computeUrl = args.url!
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, 'fixtures'), { recursive: true })

let passed = 0
function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`未通过：${message}`)
  passed++
  console.log(`  [通过] ${message}`)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ffmpeg = (...list: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...list])

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({
    compute: { url: computeUrl, pollMs: 1000 },
  }),
})
async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${host.url}${path}`, {
    method,
    headers: body === undefined || body instanceof FormData ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any }
}
const form = (fields: Record<string, string>, files: Array<[string, string]>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, file] of files) data.append(key, new Blob([readFileSync(file)]), file.split('/').pop())
  return data
}
async function waitTask(id: number, ms = 1_200_000): Promise<Task> {
  const deadline = Date.now() + ms
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    if (!['queued', 'running'].includes(task.status)) return task
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时`)
    await sleep(1500)
  }
}
const logOf = async (taskId: number) => ((await call('GET', `/api/tasks/${taskId}/log`)).body.lines as string[]).join('\n')

const vite = spawn('pnpm', ['--filter', '@cyrano/web', 'dev'], {
  cwd: repoRoot,
  env: {
    ...process.env,
    CYRANO_BACKEND_URL: host.url,
    CYRANO_WEB_PORT: String(WEB_PORT),
  },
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

/** 出错处的两句话和日志：返回页面上写的原因、下一步和日志原文，并检查三样都有、红字里没有异常原文。 */
async function inspectError(page: Page, taskId: number, label: string, rawInLog: RegExp, rawNotShown: RegExp) {
  const error = page.getByTestId(`task-error-${taskId}`)
  await error.waitFor({ timeout: 30_000 })
  const what = ((await error.textContent()) ?? '').trim()
  const next = ((await page.getByTestId(`task-error-next-${taskId}`).textContent()) ?? '').trim()
  console.log(`    ${label}页面上：${what}｜下一步：${next}`)
  check(!rawNotShown.test(what), `${label}红字里没有异常原文`)
  await page.getByTestId(`task-log-toggle-${taskId}`).click()
  const log = ((await page.getByTestId(`task-log-${taskId}`).textContent()) ?? '').trim()
  console.log(`    ${label}日志结尾：${log.split('\n').slice(-3).join(' ⏎ ').slice(0, 400)}`)
  check(rawInLog.test(log), `${label}“看日志”能打开，里面有原文：${rawInLog}`)
  const retryCount =
    (await page.getByTestId(`task-retry-${taskId}`).count()) + (await page.locator('[data-action="retry"]').count())
  check(retryCount >= 1, `${label}给了“重试”`)
  return { what, next, log }
}

try {
  for (let waited = 0; ; waited += 500) {
    if (
      await fetch(web('/')).then(
        (response) => response.ok,
        () => false,
      )
    )
      break
    if (waited > 60_000) throw new Error('前端没有起来')
    await sleep(500)
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1000 },
  })
  const health = (await (await fetch(`${computeUrl}/health`)).json()) as any
  check(health.environments.clean?.available && health.environments.gsv?.available, `计算容器 ${computeUrl} 可用，显卡：${health.gpu}`)

  const refsDir = need('refs')
  const refs = readdirSync(refsDir)
    .filter((name) => name.endsWith('.wav'))
    .sort()
  const refText = (name: string) => readFileSync(join(refsDir, name.replace(/\.wav$/, '.txt')), 'utf8').trim()
  const newCharacter = async (name: string) =>
    (await call('POST', '/api/characters', { name, language: 'ja' })).body as {
      id: number
    }
  const openCharacter = async (id: number) => {
    await page.goto(web('/characters'))
    await page.getByTestId(`character-item-${id}`).click()
  }

  // ---- 一、清洗：全是静音的素材 ----
  console.log('一、清洗：素材里混进一份全是静音的音频')
  if (want(1)) {
    const character = await newCharacter('清洗出错')
    const dataset = (await call('GET', `/api/datasets?characterId=${character.id}`)).body
    const good = join(root, 'fixtures', '好的.wav')
    ffmpeg('-i', join(refsDir, refs[0]!), '-ar', '44100', '-ac', '2', good)
    const broken = join(root, 'fixtures', '静音.wav')
    ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '4', broken)
    const upload = await call(
      'POST',
      `/api/datasets/${dataset.id}/materials`,
      form({}, [
        ['file', good],
        ['file', broken],
      ]),
    )
    console.log(`    上传：${upload.status} ${upload.status === 201 ? '' : JSON.stringify(upload.body.error ?? upload.body)}`)
    check(upload.status === 201, '静音的素材能传上去（它是合法的音频，上传时挡不住）')
    await openCharacter(character.id)
    await page.getByTestId('step-action-separate').click()
    await page.getByTestId('step-clean').and(page.locator('[data-state="error"]')).waitFor({ timeout: 600_000 })
    const { taskId } = (await call('GET', `/api/datasets/${dataset.id}`)).body
    const task = (await call('GET', `/api/tasks/${taskId}`)).body as Task
    console.log(`    任务各步：${task.steps.map((step) => `${step.name}:${step.status}`).join('，')}；错误码 ${task.error?.code}`)
    const shown = await inspectError(page, taskId, '清洗：', /静音\.wav/, /Traceback|Error opening|Invalid data/)
    check(/出错/.test(shown.what) && /静音\.wav/.test(shown.what), '清洗：红字写明哪一步、哪个文件')
    check(!/未知错误/.test(shown.what), '清洗：认出了原因')
    await page.screenshot({ path: join(root, 'clean.png') })
  }

  // ---- 二、训练：显存被别的程序占着 ----
  console.log('二、训练：显卡的显存被另一个程序占着')
  let hog: ReturnType<typeof spawn> | null = null
  const stopHog = () => {
    hog?.kill()
    try {
      execFileSync('docker', ['exec', 'cyrano-compute', 'pkill', '-f', 'torch.cuda.mem_get_info'])
    } catch {
      // 已经没有了。
    }
  }
  try {
    if (!want(2)) throw new Error('skip')
    const character = await newCharacter('训练出错')
    const dataset = (await call('GET', `/api/datasets?characterId=${character.id}`)).body
    const files = refs.map((name) => ['file', join(refsDir, name)] as [string, string])
    const imported = await call('POST', `/api/datasets/${dataset.id}/imports`, form({ purpose: 'tts' }, files))
    check(imported.status === 202, '导入已清洗好的音频（只做识别）')
    check((await waitTask(imported.body.taskId)).status === 'succeeded', '识别成功')
    check((await call('POST', `/api/datasets/${dataset.id}/review/complete`)).status === 200, '校对完成')
    hog = spawn(
      'docker',
      [
        'exec',
        'cyrano-compute',
        '/opt/cyrano/envs/gsv/python/bin/python',
        '-c',
        'import torch,time\nfree,total=torch.cuda.mem_get_info()\nx=torch.empty(int(free-0.9*2**30),dtype=torch.uint8,device="cuda")\nprint("held",flush=True)\ntime.sleep(3600)',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    await new Promise<void>((resolve, reject) => {
      hog!.stdout!.on('data', (chunk) => String(chunk).includes('held') && resolve())
      hog!.on('exit', () => reject(new Error('占显存的进程没起来')))
    })
    console.log(
      '    另一个进程占住了显存：' +
        execFileSync('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader'], { encoding: 'utf8' }).trim(),
    )
    await openCharacter(character.id)
    await page.getByTestId('step-model').waitFor()
    await sleep(1500)
    if ((await page.getByTestId('step-model').getAttribute('data-expanded')) !== 'true') await page.getByTestId('step-toggle-model').click()
    await page
      .getByTestId('train-gsv-open')
      .waitFor({ state: 'visible', timeout: 10_000 })
      .catch(async () => {
        await page.screenshot({ path: join(root, 'model-step.png') })
        throw new Error('训练按钮没出来，见 model-step.png')
      })
    await page.getByTestId('train-gsv-open').click()
    await page.getByTestId('training-model-name').fill('显存被占')
    await page.getByTestId('training-params').locator('summary').click()
    await page.getByTestId('training-param-sovitsEpochs').fill('1')
    await page.getByTestId('training-param-gptEpochs').fill('1')
    await page.getByTestId('training-submit').click()
    let training: any
    for (let i = 0; i < 100 && !training; i++) {
      training = (await call('GET', `/api/gsv/trainings?characterId=${character.id}`)).body[0]
      if (!training) await sleep(200)
    }
    const task = await waitTask(training.taskId)
    console.log(`    任务各步：${task.steps.map((step) => `${step.name}:${step.status}`).join('，')}；错误码 ${task.error?.code}`)
    check(task.status === 'failed', `训练真的失败了：${task.error?.message?.slice(0, 120)}`)
    await page.getByTestId(`training-item-status-${training.id}`).waitFor({ timeout: 30_000 })
    const shown = await inspectError(page, training.taskId, '训练：', /memory|显存|Error/i, /Traceback|CUDA|OutOfMemory/)
    check(/显存/.test(shown.what), '训练：认出是显存不够')
    check(/批大小|关掉其他占用显卡/.test(shown.next), '训练：下一步写了怎么办')
    await page.screenshot({ path: join(root, 'training.png') })
  } catch (error) {
    if ((error as Error).message !== 'skip') throw error
  } finally {
    stopHog()
  }

  // ---- 三、合成：登记好的模型文件后来坏了 ----
  console.log('三、合成：登记好的模型文件后来在磁盘上坏了（语言模型权重只剩前半截）')
  if (want(3)) {
    const character = await newCharacter('合成出错')
    const ref = refs[0]!
    const reference = await call(
      'POST',
      '/api/gsv/references',
      form({ characterId: String(character.id), text: refText(ref) }, [['file', join(refsDir, ref)]]),
    )
    check(reference.status === 201, '登记参考音频')
    const model = await call(
      'POST',
      '/api/gsv/models',
      form({ characterId: String(character.id), name: '后来坏掉的模型' }, [
        ['gpt', need('gpt')],
        ['sovits', need('sovits')],
      ]),
    )
    check(model.status === 201, '导入完整的模型')
    // 坏的权重导入时就被挡下（导入时会读一遍）；这里是导入之后磁盘上的文件坏了：语言模型权重只剩前半截。
    const stored = execFileSync('find', [join(root, 'data'), '-name', '*.ckpt', '-not', '-path', '*/.tmp/*'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean)
    check(stored.length === 1, `找到登记后存着的语言模型权重：${stored.join(' ')}`)
    truncateSync(stored[0]!, Math.floor(statSync(stored[0]!).size / 2))
    const dubbing = await call(
      'POST',
      '/api/dubbings',
      form(
        {
          title: '合成出错',
          characterId: String(character.id),
          material: 'script',
          text: 'こんにちは。今日はいい天気ですね。',
          language: 'ja',
        },
        [],
      ),
    )
    check(dubbing.status === 201, '建配音工程')
    await page.goto(web(`/dubbings?id=${dubbing.body.id}`))
    await page.getByTestId('dubbing-regenerate').click()
    let taskId = 0
    for (let i = 0; i < 300 && !taskId; i++) {
      taskId =
        (await call('GET', '/api/tasks?type=dubbing&status=failed')).body.items.find((item: any) => item.belongsTo.id === dubbing.body.id)
          ?.id ?? 0
      if (!taskId) await sleep(1000)
    }
    check(taskId > 0, '合成真的失败了')
    const task = (await call('GET', `/api/tasks/${taskId}`)).body as Task
    console.log(`    任务错误：${task.error?.code}：${task.error?.message?.slice(0, 200)}`)
    const shown = await inspectError(page, taskId, '合成：', /\S/, /Traceback|PytorchStreamReader|unpickling/)
    check(/模型文件损坏/.test(shown.what), '合成：认出是模型文件损坏')
    check(/换一个模型|重新训练|重新导入/.test(shown.next), '合成：下一步写了怎么办')
    const [first] = (await call('GET', `/api/dubbings/${dubbing.body.id}/lines?page=1&size=100`)).body.items as Array<{ id: number }>
    await page.getByTestId(`line-row-${first!.id}`).click()
    const failure = ((await page.getByTestId('line-failure').textContent()) ?? '').trim()
    console.log(`    逐句面板：${failure}`)
    check(/模型文件损坏/.test(failure), '合成：逐句面板写的也是模型文件损坏')
    await page.screenshot({ path: join(root, 'synthesis.png') })
  }

  // ---- 四、导出：源视频不见了 ----
  console.log('四、导出：配音工程的源视频在导出前被删掉了')
  if (want(4)) {
    const character = await newCharacter('导出出错')
    const video = join(root, 'fixtures', '一段.mp4')
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x180:rate=15:duration=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:sample_rate=44100:duration=10',
      '-c:v',
      'mpeg4',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      video,
    )
    const srt = join(root, 'fixtures', '一段.srt')
    writeFileSync(srt, '1\n00:00:00,000 --> 00:00:03,000\nこんにちは。\n\n2\n00:00:04,000 --> 00:00:07,000\nさようなら。\n')
    const dubbing = await call(
      'POST',
      '/api/dubbings',
      form(
        {
          title: '导出出错',
          characterId: String(character.id),
          material: 'video-subtitle',
        },
        [
          ['file', video],
          ['subtitle', srt],
        ],
      ),
    )
    check(dubbing.status === 201, '建视频加字幕的配音工程')
    const id = dubbing.body.id as number
    const stored = execFileSync('find', [join(root, 'data'), '-path', `*dubbings/${id}/*`, '-name', '*.mp4'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean)
    console.log(`    工程里的视频文件：${stored.join(' ')}`)
    check(stored.length >= 1, '找到工程里存着的源视频')
    for (const file of stored) rmSync(file)
    await page.goto(web(`/dubbings?id=${id}`))
    await page.getByTestId('export-primary').click()
    await page.getByTestId('export-allow-incomplete').check()
    await page.getByTestId('export-start').click()
    let record: any
    for (let i = 0; i < 120 && record?.status !== 'failed'; i++) {
      record = (await call('GET', `/api/dubbings/${id}/exports`)).body[0]
      if (record?.status !== 'failed') await sleep(500)
    }
    check(record?.status === 'failed', '导出真的失败了')
    const task = (await call('GET', `/api/tasks/${record.taskId}`)).body as Task
    console.log(`    任务错误：${task.error?.code}：${task.error?.message?.slice(0, 200)}`)
    const shown = await inspectError(page, record.taskId, '导出：', /\S/, /Traceback|ENOENT|No such file/)
    check(/源文件|找不到|不见了/.test(shown.what), '导出：说清是源文件不见了')
    check(/重新导入|重新建|放回/.test(shown.next), '导出：下一步写了怎么办')
    await page.screenshot({ path: join(root, 'export.png') })
  }

  await browser.close()
  console.log(`\n全部通过：${passed} 项，用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒`)
} finally {
  stopVite()
  await host.close()
}
