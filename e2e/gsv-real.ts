// 用真实的 GSV 验证“GSV 适配”的完成标准：宿主能拉起和停止 GSV，不留下残余进程。
// 不下载任何东西，用本机已有的 GSV 源码和运行环境：在 .verify/gsv-real 下建运行目录，
// 把 gsv、env 链接到已有的位置，环境定义用“已就绪”的那份，其余全走生产代码。
//
// 用法：
//   pnpm tsx e2e/gsv-real.ts --gsv <GSV 源码目录> --env <运行环境前缀> \
//     --gpt <语言模型权重> --sovits <声学模型权重> [--gpt2 <另一个语言模型> --sovits2 <另一个声学模型>] \
//     --ref <参考音频> --ref-text <参考文本> --ref-lang ja --text <要合成的文本> --text-lang zh
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { processesUnder } from '@cyrano/plugin-gsv/testing'

const { values: args } = parseArgs({
  options: {
    gsv: { type: 'string' },
    env: { type: 'string' },
    gpt: { type: 'string' },
    sovits: { type: 'string' },
    gpt2: { type: 'string' },
    sovits2: { type: 'string' },
    ref: { type: 'string' },
    'ref-text': { type: 'string' },
    'ref-lang': { type: 'string', default: 'zh' },
    text: { type: 'string', default: '你好，这是一次真实的合成测试。' },
    'text-lang': { type: 'string', default: 'zh' },
    child: { type: 'boolean', default: false },
  },
})

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const root = join(repoRoot, '.verify', 'gsv-real')
const self = fileURLToPath(import.meta.url)

function makeHost(): Promise<Host> {
  return createHost({
    rootDir: root,
    dataDir: join(root, 'data'),
    port: 0,
    webDist: null,
    quiet: true,
    definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck() }),
  })
}

// 子进程模式：作为独立的宿主进程拉起 GSV，等着被结束。退出方式与 packages/host/src/main.ts 相同。
if (args.child) {
  const host = await makeHost()
  await host.ctx.get('gsv')!.start({ gptPath: args.gpt!, sovitsPath: args.sovits!, label: '验证模型' })
  console.log('GSV_RUNNING')
  const shutdown = async () => {
    await host.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
  await new Promise(() => undefined)
}

const required = (name: keyof typeof args) => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}
const gsvDir = realpathSync(required('gsv'))
const envDir = realpathSync(required('env'))

// GSV 的进程都在 GSV 目录里运行，或命令行里带着运行目录。
// GSV 目录只看工作目录：本脚本的参数里也带着它下面的权重路径。
function leftovers() {
  const seen = new Map<number, string>()
  const inGsv = processesUnder(gsvDir).filter((item) => item.cwd === gsvDir || item.cwd.startsWith(`${gsvDir}/`))
  for (const item of [...processesUnder(root), ...inGsv]) {
    if (item.pid !== process.pid) seen.set(item.pid, item.cmdline)
  }
  return [...seen].map(([pid, cmdline]) => ({ pid, cmdline }))
}

function gpuPids(): number[] {
  try {
    return execFileSync('nvidia-smi', ['--query-compute-apps=pid', '--format=csv,noheader'], { encoding: 'utf8' })
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => pid > 0)
  } catch {
    return []
  }
}

async function expectClean(stage: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const left = leftovers()
    if (!left.length) break
    if (Date.now() > deadline) throw new Error(`${stage}：残留进程 ${JSON.stringify(left)}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  console.log(`  [通过] ${stage}：没有残留进程；显卡上的计算进程：${JSON.stringify(gpuPids())}`)
}

async function timed<T>(label: string, task: () => Promise<T>): Promise<T> {
  const started = Date.now()
  const result = await task()
  console.log(`  ${label}：${((Date.now() - started) / 1000).toFixed(1)} 秒`)
  return result
}

if (leftovers().length) throw new Error(`开始前 GSV 目录下已有进程：${JSON.stringify(leftovers())}`)

rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
symlinkSync(gsvDir, join(root, 'gsv'))
symlinkSync(envDir, join(root, 'env'))

const model = { gptPath: required('gpt'), sovitsPath: required('sovits'), label: '验证模型' }
const synthesis = (text: string, which = model) => ({
  model: which,
  text,
  textLang: args['text-lang']!,
  refAudioPath: required('ref'),
  promptText: required('ref-text'),
  promptLang: args['ref-lang']!,
})

console.log('一、宿主内：识别权重、按需拉起、合成、切换模型、关掉插件')
let host = await makeHost()
const api = (path: string, init?: RequestInit) =>
  fetch(`${host.url}${path}`, { ...init, headers: { 'content-type': 'application/json' } }).then((r) => r.json())
const gsv = () => host.ctx.get('gsv')!

console.log('  权重版本：', await timed('识别权重', () => gsv().identifyWeights(model)))
console.log('  环境状态里的 gsv（合成前）：', (await api('/api/environment')).gsv)
const result = await timed('首次合成（含拉起 GSV、切换模型）', () => gsv().synthesize(synthesis(args.text!)))
const out = join(root, 'out.wav')
writeFileSync(out, result.audio)
console.log(`  合成结果：${result.mediaType}，${result.audio.length} 字节，前四字节 ${result.audio.subarray(0, 4).toString()}，已存到 ${out}`)
console.log('  环境状态里的 gsv（合成后）：', (await api('/api/environment')).gsv)
await timed('再次合成（模型已装着）', () => gsv().synthesize(synthesis('第二句。')))

if (args.gpt2 && args.sovits2) {
  const other = { gptPath: args.gpt2, sovitsPath: args.sovits2, label: '另一个模型' }
  const jobs = [model, other, model, other].map((which, index) =>
    gsv().synthesize(synthesis(`并发第${index + 1}句。`, which)),
  )
  const outputs = await timed('两个模型交替并发合成四句', () => Promise.all(jobs))
  console.log(`  四句都成功：${outputs.map((item) => item.audio.length).join('、')} 字节`)
}

const gsvPids = leftovers().map((item) => item.pid)
console.log(`  运行中的 GSV 进程：${gsvPids.join('、')}；其中在用显卡的：${gpuPids().filter((pid) => gsvPids.includes(pid)).join('、') || '无'}`)
await api('/api/plugins/gsv', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
await expectClean('插件被关掉')
console.log('  环境状态里的 gsv（插件关掉后）：', (await api('/api/environment')).gsv)

console.log('二、宿主正常关闭')
await api('/api/plugins/gsv', { method: 'PATCH', body: JSON.stringify({ enabled: true }) })
await timed('拉起 GSV', () => gsv().start(model))
await host.close()
await expectClean('宿主正常关闭')

for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
  console.log(`${signal === 'SIGTERM' ? '三、宿主进程收到退出信号' : '四、宿主进程被强制结束'}（${signal}）`)
  const child = spawn(process.execPath, ['--import', 'tsx', self, '--child', '--gpt', model.gptPath, '--sovits', model.sovitsPath], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await timed('独立宿主进程拉起 GSV', () =>
    new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (chunk: Buffer) => chunk.toString().includes('GSV_RUNNING') && resolve())
      child.once('exit', (code) => reject(new Error(`宿主进程提前退出：${code}`)))
    }),
  )
  console.log(`  GSV 进程：${leftovers().map((item) => item.pid).join('、')}`)
  child.kill(signal)
  await new Promise((resolve) => child.once('exit', resolve))
  await expectClean(`宿主 ${signal}`)
}

console.log('五、被强制结束后重新启动，能再次拉起并合成')
host = await makeHost()
await timed('合成', () => gsv().synthesize(synthesis('重新启动后的合成。')))
await host.close()
await expectClean('最后关闭')
console.log('全部通过')
