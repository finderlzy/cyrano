// 用真实的计算容器、真实的清洗模型和真实的浏览器验证“清洗中途出错后继续，不重跑已完成的步骤和已处理完的文件”：
// 传三份素材：两份真人语音拼成的音频，中间夹一份纯静音的“坏文件”。去背景音对静音照常，去混响读到静音会报错，
// 切片对静音切不出任何片段，所以这个坏文件会在这两步各出一次错：
// 一、去混响对静音那份出错：页面上清洗校对这一步变红，红字写明“去混响在‘静音.wav’出错”，失败块给“重试这一步”，切片块给“跳过去混响”，还有“看日志”；
//     删掉坏文件后继续：去背景音不再跑，去混响只补还没做的那一份，切片、识别两份一次做完，得到切片和识别文本；
// 二、同样的素材点“跳过去混响”：这一步从任务里去掉，接着切片对静音出错（切片可跳过，识别块给出“跳过切片”），删掉它再继续；
// 每一步把所有素材一次交给脚本，只起一个进程；做完一份交回一份，出错前做完的留下。
// 靠计算容器的运行记录核对每一步起了几个进程，证明已完成的步骤和已处理完的文件没有重跑。
//
// 不下载任何东西。计算容器要先起好：pnpm compute:build && pnpm compute:stage -- ... && pnpm compute:start
// 宿主在本机跑（和 pnpm dev 一样），用户数据放在 .verify/clean-resume-real 下，计算端指向计算容器。
//
// 用法：
//   pnpm tsx e2e/clean-resume-real.ts --refs <一批短音频所在目录> [--url http://127.0.0.1:3300] [--count 8]
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import type { Task } from '../packages/shared/src/task'

const { values: args } = parseArgs({
  options: {
    refs: { type: 'string' },
    url: { type: 'string', default: 'http://127.0.0.1:3300' },
    count: { type: 'string', default: '8' },
  },
})
if (!args.refs) throw new Error('缺少参数 --refs')

const WEB_PORT = 5187
const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const root = join(repoRoot, '.verify', 'clean-resume-real')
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
const agent = async (path: string) => (await fetch(`${computeUrl}${path}`)).json() as Promise<any>
const ffmpeg = (...list: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...list])

console.log('零、计算容器起着，清洗环境可用')
const health = await agent('/health')
check(health.environments.clean?.available, `计算容器 ${computeUrl} 的清洗环境可用，显卡：${health.gpu}`)

// ---- 素材：两份真人语音（各把几段短音频拼起来），一份纯静音 ----
const refsDir = args.refs
const clips = readdirSync(refsDir).filter((name) => name.endsWith('.wav')).sort().slice(0, Number(args.count))
const gap = join(root, 'fixtures', 'gap.wav')
ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '0.8', gap)
function concat(name: string, files: string[]): string {
  const parts: string[] = []
  for (const [index, file] of files.entries()) {
    const normalized = join(root, 'fixtures', `${name}-${index}.wav`)
    ffmpeg('-i', join(refsDir, file), '-ar', '44100', '-ac', '2', normalized)
    parts.push(`file '${normalized}'`, `file '${gap}'`)
  }
  const list = join(root, 'fixtures', `${name}.txt`)
  writeFileSync(list, parts.join('\n'))
  const output = join(root, 'fixtures', `${name}.wav`)
  ffmpeg('-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', output)
  return output
}
const half = Math.floor(clips.length / 2)
const first = concat('第一集', clips.slice(0, half))
const second = concat('第二集', clips.slice(half))
const bad = join(root, 'fixtures', '静音.wav')
ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '4', bad)

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({ compute: { url: computeUrl, pollMs: 1000 } }),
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
async function waitTask(id: number, ms = 1_800_000): Promise<Task> {
  const deadline = Date.now() + ms
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    if (!['queued', 'running'].includes(task.status)) return task
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时`)
    await sleep(2000)
  }
}
/** 点了按钮之后，等任务离开失败的状态（重新排上了），再等它这一轮结束。skipped 给了就先等这一步从任务里去掉。 */
async function waitAgain(id: number, skipped?: string): Promise<Task> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    if (task.status !== 'failed' && (!skipped || !task.steps.some((step) => step.id === skipped))) break
    if (Date.now() > deadline) throw new Error(`任务 ${id} 没有重新排上`)
    await sleep(300)
  }
  return waitTask(id)
}
/** 计算容器到现在起过的清洗脚本，按先后。 */
async function ranScripts(): Promise<string[]> {
  const audit = (await agent('/audit')).entries as Array<{ kind: string; argv?: string[] }>
  return audit
    .filter((entry) => entry.kind === 'run')
    .map((entry) => (entry.argv ?? []).find((item) => /\/(separate|dereverb|slice|asr)\.py$/.test(item)))
    .filter((item): item is string => !!item)
    .map((item) => item.split('/').at(-1)!)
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
  for (let waited = 0; ; waited += 500) {
    if (await fetch(web('/')).then((response) => response.ok, () => false)) break
    if (waited > 60_000) throw new Error('前端没有起来')
    await sleep(500)
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  const expectText = async (testId: string, text: string | RegExp, timeout = 1_800_000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      const content = (await page.getByTestId(testId).textContent({ timeout: 2000 }).catch(() => null)) ?? ''
      if (typeof text === 'string' ? content.includes(text) : text.test(content)) return content
      if (Date.now() > deadline) throw new Error(`${testId} 一直没出现 ${text}，现在是：${content}`)
      await sleep(1000)
    }
  }
  const waitState = async (state: string, timeout = 1_800_000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      const now = await page.getByTestId('step-clean').getAttribute('data-state', { timeout: 2000 }).catch(() => null)
      if (now === state) return
      if (Date.now() > deadline) throw new Error(`清洗校对一直没有变成 ${state}，现在是 ${now}`)
      await sleep(1000)
    }
  }

  /** 新建一个角色，传三份素材（两份语音、中间一份静音），在页面上开始清洗，等到清洗校对出错，返回要用的编号。 */
  async function startBroken(name: string) {
    const character = (await call('POST', '/api/characters', { name, language: 'ja' })).body
    const dataset = (await call('GET', `/api/datasets?characterId=${character.id}`)).body
    const form = new FormData()
    for (const file of [first, bad, second]) {
      form.append('file', new Blob([new Uint8Array(await (await import('node:fs/promises')).readFile(file))]), file.split('/').at(-1)!)
    }
    check((await call('POST', `/api/datasets/${dataset.id}/materials`, form)).status === 201, `${name}：三份素材上传成功`)
    const materials = (await call('GET', `/api/datasets/${dataset.id}/materials`)).body as Array<{ id: number; name: string }>
    await page.goto(web('/characters'))
    await page.getByTestId('character-item-' + character.id).click()
    await page.getByTestId('step-action-separate').click()
    await waitState('error')
    const taskId = (await call('GET', `/api/datasets/${dataset.id}`)).body.taskId as number
    const failed = (await call('GET', `/api/tasks/${taskId}`)).body as Task
    return { dataset, taskId, failed, badMaterial: materials.find((item) => item.name === '静音.wav')! }
  }
  const stepsOf = (task: Task) => task.steps.map((step) => step.status).join()

  console.log('一、继续：清洗到去混响时静音那份出错，删掉它再“从去混响继续”')
  const before1 = (await ranScripts()).length
  const one = await startBroken('真机验证一')
  console.log(`    任务各步：${one.failed.steps.map((step) => `${step.name}:${step.status}`).join('，')}`)
  console.log(`    任务错误：${one.failed.error?.message}`)
  check(one.failed.status === 'failed' && stepsOf(one.failed) === 'done,failed,pending,pending', '去背景音做完了，去混响失败，切片和识别没开始')
  check(one.failed.error?.code === 'preprocess_failed' && one.failed.error.details.file === '静音.wav', '错误码和 details 里写着出错的文件')
  const shown = await expectText(`task-error-${one.taskId}`, '静音.wav', 10_000)
  check(shown.includes('去混响在“静音.wav”出错'), `页面红字写明哪一步哪个文件：${shown}`)
  check((await page.getByTestId('step-action-dereverb').textContent()) === '重试这一步', '失败块上是“重试这一步”')
  check((await page.getByTestId('step-action-slice').textContent()) === '跳过去混响', '去混响可以跳过，有“跳过去混响”')
  await page.getByTestId(`task-log-toggle-${one.taskId}`).click()
  check(((await page.getByTestId(`task-log-${one.taskId}`).textContent()) ?? '').includes('去混响：静音.wav'), '看日志能看到出错的那份素材')
  await page.screenshot({ path: join(root, 'error.png') })

  const ranOne = (await ranScripts()).slice(before1)
  console.log(`    出错前起过的清洗进程：${ranOne.join(' ')}`)
  check(ranOne.filter((name) => name === 'separate.py').length === 1, '去背景音三份素材一次做完，只起一个进程')
  check(ranOne.filter((name) => name === 'dereverb.py').length === 1, '去混响只起一个进程：做完第一集，在静音那份出错，第二集还没轮到')

  await page.getByTestId('step-toggle-material').click()
  await page.getByTestId(`material-delete-${one.badMaterial.id}`).click()
  await expectText('dataset-summary', '素材 2 份', 10_000)
  await page.getByTestId('step-action-dereverb').click()
  const doneOne = await waitAgain(one.taskId)
  await waitState('active')
  check(doneOne.status === 'succeeded', '继续之后任务成功')
  const afterOne = (await ranScripts()).slice(before1 + ranOne.length)
  console.log(`    继续之后起的清洗进程：${afterOne.join(' ')}`)
  check(!afterOne.includes('separate.py'), '去背景音没有重跑')
  check(afterOne.filter((name) => name === 'dereverb.py').length === 1, '去混响只补了还没做的第二集，第一集不重做')
  check(afterOne.filter((name) => name === 'slice.py').length === 1 && afterOne.filter((name) => name === 'asr.py').length === 1, '切片、识别都是两份一次做完')
  const logOne = (await call('GET', `/api/tasks/${one.taskId}/log`)).body.lines.join('\n') as string
  check(logOne.includes('第一集.wav 已经做完，跳过'), '日志里写着第一集在去混响这一步已经做完、跳过')
  const sliceList = (await call('GET', `/api/datasets/${one.dataset.id}/slices?size=100`)).body.items as Array<{ materialId: number; text: string }>
  console.log(`    得到 ${sliceList.length} 段切片，例：${sliceList.slice(0, 3).map((slice) => slice.text).join(' / ')}`)
  check(sliceList.length >= 2 && new Set(sliceList.map((slice) => slice.materialId)).size === 2, '两份素材都有切片')
  check(sliceList.filter((slice) => slice.text.trim()).length >= sliceList.length / 2, '识别出了文本')
  const datasetOne = (await call('GET', `/api/datasets/${one.dataset.id}`)).body
  check(datasetOne.pendingMaterialCount === 0 && datasetOne.unreviewedCount === sliceList.length, '素材都标为已清洗，切片都没校对')
  await page.screenshot({ path: join(root, 'done.png') })

  console.log('二、跳过：同样的素材，去混响出错后点“跳过去混响”；接着在切片这一步静音那份又出错（切片现在也能跳过），删掉它再继续')
  const before2 = (await ranScripts()).length
  const two = await startBroken('真机验证二')
  check(stepsOf(two.failed) === 'done,failed,pending,pending', '同样在去混响出错')
  const dereverbBeforeSkip = (await ranScripts()).slice(before2).filter((name) => name === 'dereverb.py').length
  await page.getByTestId('step-action-slice').click()
  const skipped = await waitAgain(two.taskId, 'dereverb')
  await waitState('error')
  console.log(`    跳过之后任务各步：${skipped.steps.map((step) => `${step.name}:${step.status}`).join('，')}`)
  console.log(`    任务错误：${skipped.error?.message}`)
  check(skipped.steps.map((step) => step.id).join() === 'separate,slice,asr', '去混响从任务里去掉了')
  check(stepsOf(skipped) === 'done,failed,pending', '去背景音做完了，切片对静音那份出错')
  check((skipped.error?.message ?? '').includes('切片在“静音.wav”出错'), '错误写明切片在静音.wav 出错')
  check((await page.getByTestId('step-state-dereverb').textContent()) === '已跳过', '页面上去混响标“已跳过”')
  check(
    (await page.getByTestId('step-action-asr').getAttribute('data-action')) === 'skip' &&
      (await page.getByTestId('step-action-asr').textContent()) === '跳过切片',
    '切片失败后识别块给“跳过切片”',
  )
  await page.getByTestId('step-toggle-material').click()
  await page.getByTestId(`material-delete-${two.badMaterial.id}`).click()
  await expectText('dataset-summary', '素材 2 份', 10_000)
  await page.getByTestId('step-action-slice').click()
  const doneTwo = await waitAgain(two.taskId)
  await waitState('active')
  check(doneTwo.status === 'succeeded', '继续之后任务成功')
  const ranTwo = (await ranScripts()).slice(before2)
  console.log(`    这一轮起过的清洗进程：${ranTwo.join(' ')}`)
  check(dereverbBeforeSkip === 1 && ranTwo.filter((name) => name === 'dereverb.py').length === 1, '去混响只在跳过之前起过一次（第一集做完、静音出错），跳过之后再没跑')
  check(ranTwo.filter((name) => name === 'separate.py').length === 1, '去背景音始终只起了一次，继续时没有重跑')
  check(
    ranTwo.filter((name) => name === 'slice.py').length === 1 && ranTwo.filter((name) => name === 'asr.py').length === 1,
    '切片：三份一次切完，静音那份切不出片段报错，另两份已经交回，删掉静音后继续不用再切；识别两份一次做完',
  )
  const datasetTwo = (await call('GET', `/api/datasets/${two.dataset.id}`)).body
  check(datasetTwo.sliceCount >= 2 && datasetTwo.pendingMaterialCount === 0, '跳过去混响、删掉坏文件之后清洗完成，得到切片')

  await browser.close()
  console.log(`\n全部通过：${passed} 项，用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒`)
} finally {
  stopVite()
  await host.close()
}
