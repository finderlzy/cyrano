// 任务队列联调用的后端：宿主跑在单独的进程里（e2e/task-host.ts），这里只负责拉起它。
// 另开一个控制口，让测试能做页面做不了的事：强杀或正常重启宿主、查看还留着哪些探针进程。
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { installFakeGsv, processesUnder, waitNoProcessesUnder } from '@cyrano/plugin-gsv/testing'
import { startE2ECompute } from './compute'

const PORT = Number(process.env.CYRANO_E2E_PORT ?? 3107)
const CONTROL = 3108
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const hostScript = fileURLToPath(new URL('./task-host.ts', import.meta.url))
const root = fileURLToPath(new URL('../.test-output/e2e-task', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
installFakeGsv(root)
// 计算容器不随宿主重启；宿主没了，它那边没人要的任务很快清掉。
process.env.CYRANO_E2E_WORKSPACE_TTL_MS = '1000'
const compute = await startE2ECompute(root, 'task')

let child: ChildProcess | null = null

function launch(): Promise<void> {
  const current = spawn(process.execPath, ['--import', 'tsx', hostScript, root, String(PORT), compute.url], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  child = current
  return new Promise((resolve, reject) => {
    let output = ''
    current.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      process.stdout.write(chunk)
      if (output.includes('READY')) resolve()
    })
    current.once('exit', (code) => reject(new Error(`宿主进程提前退出：${code}`)))
  })
}

// 只数真正在跑探针脚本的 Python，不数外面包着的守护外壳和替身那一层。
// 探针脚本在计算容器的临时工作目录里，计算容器可能是单独的容器，所以按脚本名找，不按运行目录找。
const probes = () =>
  processesUnder('/probe_step.py').filter((item) => /python3?$/.test(item.cmdline.split(' ')[0]!))

async function restart(signal: NodeJS.Signals): Promise<{ leftover: string[] }> {
  const current = child!
  const exited = new Promise((resolve) => current.once('exit', resolve))
  current.kill(signal)
  await exited
  // 宿主没了，它起的子进程也必须跟着没了。
  let leftover: string[] = []
  try {
    await waitNoProcessesUnder(root)
  } catch {
    leftover = processesUnder(root).map((item) => `${item.pid} ${item.cmdline}`)
  }
  await launch()
  return { leftover }
}

await launch()
console.log(`[e2e] task backend listening at http://127.0.0.1:${PORT}`)

const control = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://control')
  res.setHeader('content-type', 'application/json')
  const reply = (body: unknown) => res.end(JSON.stringify(body))
  if (url.pathname === '/restart') {
    const signal = (url.searchParams.get('signal') ?? 'SIGTERM') as NodeJS.Signals
    restart(signal).then(reply, (error) => {
      res.statusCode = 500
      reply({ error: String(error) })
    })
    return
  }
  if (url.pathname === '/processes') return reply(probes().map((item) => item.pid))
  res.statusCode = 404
  reply({})
})
control.listen(CONTROL, '127.0.0.1')

const shutdown = () => {
  control.close()
  const done = () => void compute.close().finally(() => process.exit(0))
  if (!child) return done()
  child.once('exit', done)
  child.kill('SIGTERM')
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
