// 用本机真实的 GSV 运行环境和显卡验证“任务队列”的完成标准：
// 任务持久化，重启不丢；显卡互斥；插件关闭时它的任务被取消。
// 不下载任何东西：在 .verify/task-real 下建运行目录，把 gsv、env 链接到已有的位置，环境定义用“已就绪”的那份。
// 宿主跑在单独的进程里（e2e/task-host.ts，全走生产代码，多装一个测试用的探针插件），才能真的强杀它。
// 探针的每一步经 GSV 适配插件在真实运行环境里起 Python，用 PyTorch 在显卡上占一块显存，
// 所以“同一时刻显卡上只有一个任务的进程”能直接从 nvidia-smi 看出来。
//
// 用法：
//   pnpm tsx e2e/task-real.ts --gsv <GSV 源码目录> --env <运行环境前缀>
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import { processesUnder, waitNoProcessesUnder } from '@cyrano/plugin-gsv/testing'
import type { Task } from '../packages/shared/src/task'

const { values: args } = parseArgs({ options: { gsv: { type: 'string' }, env: { type: 'string' } } })
if (!args.gsv || !args.env) throw new Error('用法：--gsv <GSV 源码目录> --env <运行环境前缀>')

const PORT = 3107
const WEB_PORT = 5179
const BASE = `http://127.0.0.1:${PORT}`
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const hostScript = fileURLToPath(new URL('./task-host.ts', import.meta.url))
const root = join(repoRoot, '.verify', 'task-real')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
symlinkSync(realpathSync(args.gsv), join(root, 'gsv'))
symlinkSync(realpathSync(args.env), join(root, 'env'))

let passed = 0
function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`未通过：${message}`)
  passed++
  console.log(`  [通过] ${message}`)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- 宿主进程 ----

let host: ChildProcess | null = null
async function launch(): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', hostScript, root, String(PORT)], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  host = child
  await new Promise<void>((resolve, reject) => {
    let output = ''
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      if (output.includes('READY')) resolve()
    })
    child.once('exit', (code) => reject(new Error(`宿主进程提前退出：${code}`)))
  })
}
async function kill(signal: NodeJS.Signals): Promise<void> {
  const child = host!
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill(signal)
  await exited
  host = null
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const task = async (id: number) => (await call('GET', `/api/tasks/${id}`)).body as Task
async function waitTask(id: number, ok: (task: Task) => boolean, ms = 120_000): Promise<Task> {
  const deadline = Date.now() + ms
  for (;;) {
    const current = await task(id)
    if (ok(current)) return current
    if (Date.now() > deadline) throw new Error(`任务 ${id} 没有到达期望的状态：${JSON.stringify(current)}`)
    await sleep(200)
  }
}
async function enqueue(seconds: number, extra: Record<string, unknown> = {}): Promise<number> {
  const reply = await call('POST', '/api/task-probe/tasks', {
    steps: [
      { id: 'warm', name: '预热', seconds: 0.5, gpu: true },
      { id: 'work', name: '占用显卡', seconds, gpu: true },
    ],
    ...extra,
  })
  if (reply.status !== 202) throw new Error(`发起任务失败：${JSON.stringify(reply.body)}`)
  return reply.body.id
}

// ---- 显卡上的进程 ----

// 跑着探针脚本的进程。探针在计算容器里跑，宿主看不到它的工作目录，只能按命令行里的脚本名找。
function probePids(): Set<number> {
  return new Set(
    processesUnder('probe_step.py')
      .filter((item) => !item.cmdline.includes('cyrano-guard'))
      .map((item) => item.pid),
  )
}
// nvidia-smi 列出的、属于本次验证的探针进程。
function probesOnGpu(): number[] {
  const output = execFileSync('nvidia-smi', ['--query-compute-apps=pid', '--format=csv,noheader'], { encoding: 'utf8' })
  const ours = probePids()
  return output.split('\n').map((line) => Number(line.trim())).filter((pid) => ours.has(pid))
}

// 后台每 200 毫秒看一次显卡，记下同时在显卡上的探针进程最多有几个、出现过哪些。
function sampleGpu() {
  const seen = new Set<number>()
  let max = 0
  let samples = 0
  let stopped = false
  const loop = (async () => {
    while (!stopped) {
      const pids = probesOnGpu()
      pids.forEach((pid) => seen.add(pid))
      max = Math.max(max, pids.length)
      samples++
      await sleep(200)
    }
  })()
  return {
    async stop() {
      stopped = true
      await loop
      return { seen, max, samples }
    },
  }
}

const gpuName = execFileSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], { encoding: 'utf8' }).trim()
console.log(`显卡：${gpuName}；GSV：${realpathSync(args.gsv)}；运行环境：${realpathSync(args.env)}`)

await launch()
let vite: ChildProcess | null = null
try {
  console.log('一、显卡互斥：三个任务一起发起，显卡上同一时刻只有一个任务的进程')
  const sampler = sampleGpu()
  const ids = [await enqueue(3), await enqueue(3), await enqueue(3)]
  const second = await task(ids[1]!)
  const third = await task(ids[2]!)
  check(second.status === 'queued' && third.status === 'queued' && third.position === 2, `后两个在排队，第三个前面还有 ${third.position} 个`)
  for (const id of ids) await waitTask(id, (current) => current.status === 'succeeded')
  const result = await sampler.stop()
  check(result.max === 1, `采样 ${result.samples} 次，显卡上同时最多 ${result.max} 个探针进程`)
  check(result.seen.size >= 3, `每个任务都真的上了显卡：共出现过 ${result.seen.size} 个不同的进程`)
  const state = (await call('GET', '/api/task-probe/state')).body as { runs: string[]; maxRunning: number }
  check(
    state.runs.join(',') === ids.flatMap((id) => [`${id}:warm`, `${id}:work`]).join(','),
    `按发起顺序一个接一个执行：${state.runs.join(' → ')}`,
  )

  console.log('二、取消运行中的任务：显卡上的进程被终止，之后才轮到下一个')
  const running = await enqueue(60)
  const next = await enqueue(1)
  await waitTask(running, (current) => current.steps[1]?.status === 'running')
  for (let i = 0; i < 100 && !probesOnGpu().length; i++) await sleep(200)
  const before = probesOnGpu()
  check(before.length === 1, `运行中的任务在显卡上：进程 ${before[0]}`)
  const cancelled = await call('POST', `/api/tasks/${running}/cancel`)
  check(cancelled.status === 200 && cancelled.body.status === 'cancelled', '取消接口返回已取消')
  await waitTask(next, (current) => current.status !== 'queued')
  check(!probePids().has(before[0]!), `下一个开始时，被取消的进程 ${before[0]} 已经不在`)
  await waitTask(next, (current) => current.status === 'succeeded')

  console.log('三、被任务使用的角色不能删')
  const character = (await call('POST', '/api/characters', { name: '任务验证', language: 'zh' })).body
  const using = await enqueue(60, { uses: [{ type: 'character', id: character.id }] })
  await waitTask(using, (current) => current.status === 'running')
  const blocked = await call('DELETE', `/api/characters/${character.id}`)
  check(blocked.status === 409 && blocked.body.code === 'resource_in_use', `删除被拦下：${blocked.body.message}`)
  await call('POST', `/api/tasks/${using}/cancel`)
  check((await call('DELETE', `/api/characters/${character.id}`)).status === 204, '任务取消后能删')

  console.log('四、宿主被强杀：显卡上不留进程；重启后运行中的记为中断，排队中的接着跑')
  const killed = await enqueue(300)
  const waiting = await enqueue(1)
  await waitTask(killed, (current) => current.steps[1]?.status === 'running')
  for (let i = 0; i < 100 && !probesOnGpu().length; i++) await sleep(200)
  const victim = probesOnGpu()
  check(victim.length === 1, `强杀前任务在显卡上：进程 ${victim[0]}`)
  await kill('SIGKILL')
  await waitNoProcessesUnder(root, 15_000)
  // 探针在计算容器里：宿主没了，计算端的工作区过一阵无人联系就清掉，里面的进程随之结束。探针本身要跑 300 秒，不会自己结束。
  for (let i = 0; i < 450 && (probesOnGpu().length || probePids().size); i++) await sleep(200)
  check(probesOnGpu().length === 0 && !probePids().size, '宿主被强杀后，计算端清掉工作区，探针进程退出，显卡上没有残留')
  await launch()
  const interrupted = await task(killed)
  check(
    interrupted.status === 'failed' && interrupted.error?.code === 'interrupted' && interrupted.steps[0]?.status === 'done',
    `重启后运行中的记为中断：${interrupted.error?.message}`,
  )
  await waitTask(waiting, (current) => current.status === 'succeeded')
  check(true, '重启前排队的任务在重启后跑完')

  console.log('五、正常退出也一样')
  const stopped = await enqueue(60)
  const queued = await enqueue(1)
  await waitTask(stopped, (current) => current.steps[1]?.status === 'running')
  await kill('SIGTERM')
  await waitNoProcessesUnder(root, 15_000)
  check(probesOnGpu().length === 0, '正常退出后显卡上没有残留')
  await launch()
  check((await task(stopped)).error?.code === 'interrupted', '重启后运行中的记为中断')
  await waitTask(queued, (current) => current.status === 'succeeded')
  check(true, '排队中的接着跑完')

  console.log('六、页面：真实浏览器操作，后端和显卡都是真的')
  vite = spawn('pnpm', ['--filter', '@cyrano/web', 'dev'], {
    cwd: repoRoot,
    env: { ...process.env, CYRANO_BACKEND_URL: BASE, CYRANO_WEB_PORT: String(WEB_PORT) },
    stdio: 'ignore',
    detached: true,
  })
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${WEB_PORT}`).then((r) => r.ok, () => false)) break
    await sleep(300)
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage()
  try {
    // 重试被中断的任务：从页面点重试，看它在显卡上跑起来，再从页面取消。
    await page.goto(`http://127.0.0.1:${WEB_PORT}/tasks`)
    await page.getByTestId(`task-status-${killed}`).getByText('失败').waitFor()
    check(true, '页面显示重启前被中断的任务')
    await page.getByTestId(`task-retry-${killed}`).click()
    await page.getByTestId(`task-step-${killed}-work`).and(page.locator('[data-status="running"]')).waitFor({ timeout: 60_000 })
    check((await page.getByTestId(`task-step-${killed}-warm`).getAttribute('data-status')) === 'done', '重试后已完成的预热步骤没有重做')
    for (let i = 0; i < 100 && !probesOnGpu().length; i++) await sleep(200)
    check(probesOnGpu().length === 1, '重试的任务在显卡上跑起来')
    await page.getByTestId(`task-cancel-${killed}`).click()
    await page.getByTestId(`task-status-${killed}`).getByText('已取消').waitFor()
    for (let i = 0; i < 50 && probePids().size; i++) await sleep(200)
    check(probesOnGpu().length === 0 && !probePids().size, '从页面取消后进程退出')

    // 在插件页关掉探针插件：它的任务被取消。
    const pluginRunning = await enqueue(60)
    const pluginQueued = await enqueue(1)
    await waitTask(pluginRunning, (current) => current.status === 'running')
    await page.goto(`http://127.0.0.1:${WEB_PORT}/plugins`)
    await page.getByTestId('plugin-toggle-task-probe').click()
    await page.getByTestId('plugin-row-task-probe').getByText('已关闭').waitFor()
    await page.getByTestId('nav-task').click()
    await page.getByTestId(`task-status-${pluginRunning}`).getByText('已取消').waitFor()
    await page.getByTestId(`task-status-${pluginQueued}`).getByText('已取消').waitFor()
    check(true, '页面上关掉插件后，它运行中和排队中的任务都显示已取消')
    await waitNoProcessesUnder(root, 15_000).catch(() => undefined)
    check(!probePids().size && probesOnGpu().length === 0, '关掉插件后显卡上没有它的进程')
    await page.screenshot({ path: join(root, 'tasks-page.png'), fullPage: true })
  } finally {
    await browser.close()
  }

  console.log(`\n全部通过，共 ${passed} 项。页面截图：${join(root, 'tasks-page.png')}`)
} finally {
  if (vite?.pid) {
    try {
      process.kill(-vite.pid, 'SIGTERM')
    } catch {
      // 已经退出。
    }
  }
  if (host) await kill('SIGTERM')
}
