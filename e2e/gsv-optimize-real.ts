// 用真实的计算容器、真实的 GSV 和真实权重，验证“GSV 推理优化”插件：
// 关闭、开启（批大小 1）、开启（批大小 4）三种配置各冷启动一次，合成同一组文本，比较耗时、显存和输出。
// 不下载任何东西，宿主在本机跑，计算端指向已起好的计算容器：pnpm compute:start
//
// 记录：
//   一、启动：冷启动到服务就绪、到首段音频的时间；推理进程的环境变量里有没有补丁目录；日志里各项补丁是否启用。
//   二、显存：推理进程常驻、合成峰值、换模型峰值（nvidia-smi 按进程量；量不到进程时退回整卡减基线）。
//   三、一致性：同一随机种子下，“关闭”和“开启且批大小 1”的输出逐样本比较；批大小 4 只比速度。
//   四、直连推理服务的额外检查（只在开启批大小 4 和关闭时做）：普通流式、加速不可用时的回退、语义流式。
//   五、BERT 截层：在容器里单独跑 e2e/gsv-optimize-bert-check.py，与原版逐元素比较。
//
// 两次配置之间先停掉计算容器里残留的推理服务：宿主重启后管理器认不出旧服务，不停就会沿用旧配置。
//
// 用法：
//   pnpm tsx e2e/gsv-optimize-real.ts --pro-gpt <v2Pro .ckpt> --pro-sovits <v2Pro .pth> \
//     --plus-gpt <v2ProPlus .ckpt> --plus-sovits <v2ProPlus .pth> --ref <3 到 10 秒的参考音频> --ref-text <参考文本> \
//     [--ref-lang ja] [--url http://127.0.0.1:3300] [--container cyrano-compute] [--phases off,on1,on4] [--bert]
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import type { GsvModel } from '../packages/shared/src/gsv'

const run = promisify(execFile)

const { values: args } = parseArgs({
  options: {
    'pro-gpt': { type: 'string' },
    'pro-sovits': { type: 'string' },
    'plus-gpt': { type: 'string' },
    'plus-sovits': { type: 'string' },
    ref: { type: 'string' },
    'ref-text': { type: 'string' },
    'ref-lang': { type: 'string', default: 'ja' },
    url: { type: 'string', default: 'http://127.0.0.1:3300' },
    container: { type: 'string', default: 'cyrano-compute' },
    // 跑哪几种配置；off 关闭，on1 开启批大小 1，on4 开启批大小 4。
    phases: { type: 'string', default: 'off,on1,on4' },
    // 再做 BERT 截层的核对（要先停掉推理服务，会载入两份 BERT）。
    bert: { type: 'boolean', default: false },
    // 只做 BERT 核对，不跑合成。
    'bert-only': { type: 'boolean', default: false },
    // 排查输出差异：开启、批大小 1，用环境变量关掉指定补丁（如 e 或 e,g），只合成 zh 一句，与已有的“关闭”结果比较。
    skip: { type: 'string' },
    // 配合 --skip：用贪心解码（top_k=1），排除随机采样对微小数值误差的放大。--skip none 表示一个补丁都不关。
    greedy: { type: 'boolean', default: false },
  },
})
const need = (name: keyof typeof args): string => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const root = join(repoRoot, '.verify', 'gsv-optimize-real')
const computeUrl = args.url!
const container = args.container!
const SEED = 1234
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const sec = (ms: number) => Math.round(ms / 100) / 10
const mib = (value: number) => Math.round(value)

let passed = 0
const failures: string[] = []
function check(condition: unknown, message: string): boolean {
  if (condition) {
    passed++
    console.log(`  [通过] ${message}`)
  } else {
    failures.push(message)
    console.log(`  [未通过] ${message}`)
  }
  return Boolean(condition)
}

// ---------------------------------------------------------------- 计算容器和显卡

async function dockerExec(...argv: string[]): Promise<string> {
  const { stdout } = await run('docker', ['exec', container, ...argv], { maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

/** 停掉计算容器里残留的推理服务，并等显卡上不再有它的进程。 */
async function stopLeftoverService(): Promise<void> {
  const response = await fetch(`${computeUrl}/services/gsv-tts`, { method: 'DELETE' }).catch(() => undefined)
  if (response && ![204, 404].includes(response.status)) throw new Error(`停残留的推理服务失败：${response.status}`)
  for (let i = 0; i < 100; i++) {
    const left = (await dockerExec('ps', '-eo', 'pid,args')).split('\n').filter((line) => line.includes('api_v2.py'))
    if (!left.length) return
    await sleep(300)
  }
  throw new Error('推理进程没有退出')
}

/** 推理进程在容器里和在宿主上的进程号。 */
async function inferencePids(): Promise<{ inside: number; host: number } | undefined> {
  const inside = (await dockerExec('ps', '-eo', 'pid,args')).split('\n').find((line) => line.includes('api_v2.py'))
  const host = (await run('docker', ['top', container, '-eo', 'pid,args'])).stdout.split('\n').find((line) => line.includes('api_v2.py'))
  if (!inside || !host) return undefined
  return { inside: Number(inside.trim().split(/\s+/)[0]), host: Number(host.trim().split(/\s+/)[0]) }
}

/** 一次读显卡：整卡已用，以及各进程各自的用量。 */
async function smi(): Promise<{ total: number; byPid: Map<number, number> }> {
  const [total, apps] = await Promise.all([
    run('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits']),
    run('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']),
  ])
  const byPid = new Map<number, number>()
  for (const line of apps.stdout.split('\n')) {
    const [pid, used] = line.split(',').map((item) => Number(item.trim()))
    if (pid && Number.isFinite(used)) byPid.set(pid, used!)
  }
  return { total: Number(total.stdout.trim()), byPid }
}

/** 显存取样：后台每隔一会儿读一次，记下窗口内的峰值。量得到进程用量就用它，否则用整卡减去开始前的基线。 */
class Vram {
  pid: number | undefined
  baseline = 0
  private timer: Promise<void> | undefined
  private running = false
  private peak = 0
  private perProcess = false

  async setBaseline(): Promise<void> {
    this.baseline = (await smi()).total
  }

  async read(): Promise<{ mib: number; perProcess: boolean }> {
    const sample = await smi()
    const own = this.pid ? sample.byPid.get(this.pid) : undefined
    return own !== undefined ? { mib: own, perProcess: true } : { mib: sample.total - this.baseline, perProcess: false }
  }

  /** 跑一段操作，同时取样，返回操作结果、窗口内峰值、前后的用量。 */
  async window<T>(task: () => Promise<T>): Promise<{ result: T; peak: number; before: number; after: number; perProcess: boolean }> {
    const before = await this.read()
    this.peak = before.mib
    this.perProcess = before.perProcess
    this.running = true
    this.timer = (async () => {
      while (this.running) {
        try {
          const now = await this.read()
          this.peak = Math.max(this.peak, now.mib)
          this.perProcess = now.perProcess
        } catch {
          // 偶尔读不到就跳过。
        }
        await sleep(60)
      }
    })()
    let result: T
    try {
      result = await task()
    } finally {
      this.running = false
      await this.timer
    }
    await sleep(500)
    const after = await this.read()
    return { result, peak: Math.max(this.peak, after.mib), before: before.mib, after: after.mib, perProcess: this.perProcess }
  }
}

/** 推理服务的日志，只留最近 40 行；这里勤着取，按重叠拼成完整的一份。 */
class LogTail {
  readonly lines: string[] = []
  private running = false
  private loop: Promise<void> | undefined
  private last: string[] = []

  start(): void {
    this.running = true
    this.loop = (async () => {
      while (this.running) {
        await this.poll()
        await sleep(150)
      }
    })()
  }

  async stop(): Promise<void> {
    await this.poll()
    this.running = false
    await this.loop
  }

  private async poll(): Promise<void> {
    try {
      const response = await fetch(`${computeUrl}/services/gsv-tts`)
      if (!response.ok) return
      const log = ((await response.json()) as { log: string[] }).log
      // 找上一次的尾巴在这一次里的位置，之后的是新行。
      let from = 0
      for (let size = Math.min(this.last.length, log.length); size > 0; size--) {
        const tail = this.last.slice(-size)
        if (tail.every((line, index) => line === log[index])) {
          from = size
          break
        }
      }
      this.lines.push(...log.slice(from))
      this.last = log
    } catch {
      // 服务还没起来。
    }
  }
}

// ---------------------------------------------------------------- 输入

const modelPro: GsvModel = { gptPath: need('pro-gpt'), sovitsPath: need('pro-sovits'), label: 'v2Pro' }
const modelPlus: GsvModel = { gptPath: need('plus-gpt'), sovitsPath: need('plus-sovits'), label: 'v2ProPlus' }
const refAudioPath = need('ref')
const promptText = need('ref-text')
const promptLang = args['ref-lang']!

const texts = [
  { name: 'zh', lang: 'zh', text: '你好，这是一次真实的合成测试，用来比较优化前后的速度和显存。' },
  { name: 'ja', lang: 'ja', text: '先輩、今日は一緒に帰りませんか？ちょっとお話ししたいことがあるんです。' },
  {
    name: 'long',
    lang: 'zh',
    text:
      '清晨的城市还没有完全醒来，街道上只有零星的行人。' +
      '早餐店的灯已经亮了，蒸笼里冒出白色的热气。' +
      '远处传来第一班电车驶过的声音，节奏平稳而悠长。' +
      '我握着温热的杯子，站在窗前，看着天一点点亮起来。' +
      '新的一天开始了，有些事情值得慢慢去做。' +
      '不必着急，也不必回头，只要一步一步往前走就好。',
  },
]

// ---------------------------------------------------------------- 一轮配置

type PhaseName = 'off' | 'on1' | 'on4'
const phaseConfig: Record<PhaseName, { enabled: boolean; batchSize: number; title: string }> = {
  off: { enabled: false, batchSize: 4, title: '插件关闭' },
  on1: { enabled: true, batchSize: 1, title: '插件开启，批大小 1' },
  on4: { enabled: true, batchSize: 4, title: '插件开启，批大小 4' },
}

interface SynthRecord {
  name: string
  ms: number
  peak: number
  seconds: number
  digest: string
  file: string
}

interface PhaseResult {
  phase: PhaseName
  startMs: number
  firstAudioMs: number
  environment: string[]
  patchLog: string[]
  residentAfterStart: number
  residentIdle: number
  perProcess: boolean
  synth: SynthRecord[]
  warmLongMs: number
  switchPeak: { toPlus: number; backToPro: number; before: number; afterPlus: number }
  vram: { start: number }
  extras: Record<string, unknown>
}

async function makeHost(phase: PhaseName, dirName: string = phase): Promise<Host> {
  const dir = join(root, dirName)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'data'), { recursive: true })
  const config = phaseConfig[phase]
  // 插件配置文件：开关和批大小设置都写在这里，宿主按它装载插件。
  writeFileSync(
    join(dir, 'data', 'plugins.json'),
    JSON.stringify({ version: 1, plugins: { 'gsv-optimize': { enabled: config.enabled, settings: { batchSize: config.batchSize } } } }),
  )
  return createHost({
    rootDir: dir,
    dataDir: join(dir, 'data'),
    port: 0,
    webDist: null,
    quiet: true,
    definitions: createBuiltinPlugins({ compute: { url: computeUrl, pollMs: 1000 } }),
  })
}

/** 取出 PCM 样本，统一成单声道 float32，供比较用。 */
function pcm(file: string): Float32Array {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ac', '1', '-'], { maxBuffer: 512 * 1024 * 1024 })
  return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4))
}
const durationOf = (file: string) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }))

async function runPhase(phase: PhaseName, extras: boolean): Promise<PhaseResult> {
  const config = phaseConfig[phase]
  console.log(`\n== ${config.title} ==`)
  await stopLeftoverService()
  const host = await makeHost(phase)
  const outDir = join(root, phase, 'out')
  mkdirSync(outDir, { recursive: true })
  const log = new LogTail()
  const vram = new Vram()
  try {
    const plugins = host.ctx.get('gsv')!
    await vram.setBaseline()

    log.start()
    const started = Date.now()
    const startWindow = await vram.window(async () => {
      await plugins.start(modelPro)
    })
    const startMs = Date.now() - started
    const pids = await inferencePids()
    vram.pid = pids?.host
    const startReading = await vram.read()
    console.log(`  冷启动到服务就绪：${sec(startMs)} 秒；推理进程（容器内 ${pids?.inside}，宿主 ${pids?.host}）显存 ${mib(startReading.mib)} MiB（${startReading.perProcess ? '按进程' : '整卡减基线'}）`)

    // 推理进程的环境变量：补丁目录有没有到达。
    const environment = pids
      ? (await dockerExec('sh', '-c', `tr '\\0' '\\n' < /proc/${pids.inside}/environ | grep -E '^(PYTHONPATH|CYRANO_)' || true`)).split('\n').filter(Boolean)
      : []
    for (const line of environment) console.log(`  环境变量 ${line}`)
    const pythonPath = environment.find((line) => line.startsWith('PYTHONPATH='))
    const patched = environment.some((line) => line === 'CYRANO_GSV_OPTIMIZE=1')
    if (config.enabled) {
      check(Boolean(pythonPath) && patched, 'PYTHONPATH 和开关变量到了推理进程')
    } else {
      check(!patched, '插件关闭时推理进程里没有补丁开关')
    }

    const synthesize = async (name: string, model: GsvModel, lang: string, text: string, tag = name): Promise<SynthRecord> => {
      const t0 = Date.now()
      const window = await vram.window(() =>
        plugins.synthesize({ model, text, textLang: lang, refAudioPath, promptText, promptLang, params: { seed: SEED } }),
      )
      const ms = Date.now() - t0 - 500 // 窗口结尾留了半秒等显存回落
      const file = join(outDir, `${tag}.wav`)
      writeFileSync(file, window.result.audio)
      const record = {
        name: tag,
        ms,
        peak: window.peak,
        seconds: durationOf(file),
        digest: createHash('sha256').update(window.result.audio).digest('hex').slice(0, 12),
        file,
      }
      console.log(`  合成 ${tag}：${sec(ms)} 秒出 ${record.seconds.toFixed(2)} 秒音频，显存峰值 ${mib(window.peak)} MiB`)
      return record
    }

    // 首段音频：冷启动加第一次合成（BERT 在这里才加载）。
    const synth: SynthRecord[] = []
    synth.push(await synthesize('zh', modelPro, texts[0]!.lang, texts[0]!.text))
    const firstAudioMs = startMs + synth[0]!.ms
    console.log(`  冷启动到首段音频：${sec(firstAudioMs)} 秒`)
    for (const item of texts.slice(1)) synth.push(await synthesize(item.name, modelPro, item.lang, item.text))
    const warm = await synthesize('long', modelPro, texts[2]!.lang, texts[2]!.text, 'long-warm')

    const idle = await vram.read()
    console.log(`  合成之后空闲：${mib(idle.mib)} MiB`)

    // 换模型：A 到 B，再换回来。
    const toPlus = await vram.window(() => plugins.loadModel(modelPlus))
    const plusZh = await synthesize('plus-zh', modelPlus, texts[0]!.lang, texts[0]!.text)
    synth.push(plusZh)
    const afterPlus = await vram.read()
    const backToPro = await vram.window(() => plugins.loadModel(modelPro))
    console.log(`  换模型峰值：Pro 到 ProPlus ${mib(toPlus.peak)} MiB（之前 ${mib(toPlus.before)}），换回 ${mib(backToPro.peak)} MiB`)

    const result: PhaseResult = {
      phase,
      startMs,
      firstAudioMs,
      environment,
      patchLog: [],
      residentAfterStart: startReading.mib,
      residentIdle: idle.mib,
      perProcess: idle.perProcess,
      synth,
      warmLongMs: warm.ms,
      switchPeak: { toPlus: toPlus.peak, backToPro: backToPro.peak, before: toPlus.before, afterPlus: afterPlus.mib },
      vram: { start: startWindow.peak },
      extras: {},
    }

    if (extras) result.extras = await runExtras(host, vram, config.enabled)

    await log.stop()
    // 推理服务的日志取的是上一个同名服务留下的尾巴，开头可能混着旧进程的行；
    // 每个推理进程只装一次导入钩子，从最后一次“已安装导入钩子”起才是这一轮的。
    const patchLines = log.lines.filter((line) => line.includes('[cyrano-optimize]'))
    const hooked = patchLines.map((line) => line.includes('已安装导入钩子')).lastIndexOf(true)
    result.patchLog = hooked > 0 ? patchLines.slice(hooked) : patchLines
    for (const line of result.patchLog) console.log(`  日志 ${line}`)
    if (config.enabled) {
      const text = result.patchLog.join('\n')
      check(text.includes('已安装导入钩子'), '日志：导入钩子已安装')
      for (const letter of ['a', 'b', 'c', 'd', 'e', 'f']) {
        check(result.patchLog.some((line) => line.includes(`已启用：${letter} `)), `日志：补丁 ${letter} 启用`)
      }
      check(!result.patchLog.some((line) => line.includes('g 预热') || line.includes('预热')), '日志：没有预热（补丁 g 已去掉）')
      check(!result.patchLog.some((line) => line.includes('失败')), '日志：没有补丁失败的记录')
    } else {
      check(result.patchLog.length === 0, '插件关闭时日志里没有 [cyrano-optimize]')
    }
    return result
  } finally {
    await log.stop().catch(() => undefined)
    await host.close()
    await stopLeftoverService().catch(() => undefined)
  }
}

// ---------------------------------------------------------------- 直连推理服务的额外检查

async function runExtras(host: Host, vram: Vram, enabled: boolean): Promise<Record<string, unknown>> {
  console.log('  -- 直连推理服务的额外检查')
  const compute = host.ctx.get('compute')!
  const gsv = host.ctx.get('gsv')!
  const out: Record<string, unknown> = {}
  const ref = await compute.cache(refAudioPath)
  const base = {
    text: texts[0]!.text,
    text_lang: 'zh',
    ref_audio_path: ref,
    prompt_text: promptText,
    prompt_lang: promptLang,
    media_type: 'wav',
    seed: SEED,
  }
  const post = async (label: string, body: Record<string, unknown>) => {
    const window = await vram.window(async () => {
      const response = await fetch(`${computeUrl}/services/gsv-tts/http/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = Buffer.from(await response.arrayBuffer())
      return { status: response.status, data }
    })
    const { status, data } = window.result
    const ok = status === 200 && data.length > 10_000 && data.subarray(0, 4).toString() === 'RIFF'
    console.log(`  ${label}：状态 ${status}，${data.length} 字节，显存峰值 ${mib(window.peak)} MiB，之后 ${mib(window.after)} MiB`)
    if (!ok) console.log(`    返回：${data.subarray(0, 200).toString('utf8')}`)
    return { ok, status, bytes: data.length, peak: window.peak, after: window.after }
  }

  // 普通流式：不走加速引擎，GPT 要搬回显卡；做完再搬走。
  await gsv.loadModel(modelPro)
  const ordinary = await post('普通流式（streaming_mode=true，v2Pro）', { ...base, streaming_mode: true, batch_size: 1, parallel_infer: false })
  check(ordinary.ok, '普通流式合成出声音')
  out.ordinaryStream = ordinary
  const afterOrdinary = await post('流式之后再做一次非流式', { ...base, streaming_mode: false, batch_size: 4, parallel_infer: true })
  check(afterOrdinary.ok, '流式之后非流式仍能合成')
  out.afterOrdinary = afterOrdinary
  // 搬走 GPT 是否生效，这里量不出来：流式时搬回的约 150 MiB 落在显存分配器已缓存的块里，nvidia-smi 看不到起伏。
  // 改在主流程比较“关闭”和“开启”的空闲显存。

  // 加速不可用：两项加速都关，引擎的准备返回不可用，退回普通推理。
  const fallback = await post('加速不可用的回退（关闭计算图和 FlashAttention）', {
    ...base, streaming_mode: false, batch_size: 4, parallel_infer: true, use_cuda_graph: false, use_flash_attention: false,
  })
  check(fallback.ok, '加速不可用时回退到普通推理，仍能合成')
  out.fallback = fallback
  const recovered = await post('回退之后恢复加速', { ...base, streaming_mode: false, batch_size: 4, parallel_infer: true })
  check(recovered.ok, '回退之后再开加速仍能合成')
  out.recovered = recovered

  // 批大小变化：请求用的批大小和上一次不同，引擎按新批大小重建；做完仍只留一份 GPT。
  const rebuilt = await post('批大小变化后引擎重建（batch_size=2）', { ...base, streaming_mode: false, batch_size: 2, parallel_infer: true })
  check(rebuilt.ok, '批大小变化后引擎重建，仍能合成')
  out.rebuilt = rebuilt

  // 语义流式：v2ProPlus、streaming_mode=2、batch_size=1。
  await gsv.loadModel(modelPlus)
  const semantic = await post('语义流式（gpt_streaming，v2ProPlus）', {
    ...base, streaming_mode: 2, gpt_streaming: true, batch_size: 1, parallel_infer: false,
  })
  check(semantic.ok, 'gpt_streaming 路线合成出声音')
  out.gptStreaming = semantic
  const afterSemantic = await post('语义流式之后再做一次非流式', { ...base, streaming_mode: false, batch_size: 4, parallel_infer: true })
  check(afterSemantic.ok, '语义流式之后非流式仍能合成')
  out.afterSemantic = afterSemantic
  return out
}

// ---------------------------------------------------------------- 排查：逐项关补丁

/** 单独起一种配置，只合成 zh 一句，返回音频文件。vars 是额外的推理服务环境变量，用来逐项关补丁。 */
async function quickRun(phase: PhaseName, dirName: string, vars: Record<string, string>, params: Record<string, unknown>): Promise<string> {
  await stopLeftoverService()
  const host = await makeHost(phase, dirName)
  const log = new LogTail()
  log.start()
  try {
    const gsv = host.ctx.get('gsv')!
    if (Object.keys(vars).length) gsv.registerExtension({ name: 'ablate', vars })
    const { audio } = await gsv.synthesize({
      model: modelPro, text: texts[0]!.text, textLang: texts[0]!.lang, refAudioPath, promptText, promptLang, params,
    })
    mkdirSync(join(root, dirName, 'out'), { recursive: true })
    const file = join(root, dirName, 'out', 'zh.wav')
    writeFileSync(file, audio)
    await log.stop()
    for (const line of log.lines.filter((item) => item.includes('[cyrano-optimize]') && !item.includes('已启用'))) console.log(`  日志 ${line}`)
    return file
  } finally {
    await log.stop().catch(() => undefined)
    await host.close()
    await stopLeftoverService().catch(() => undefined)
  }
}

/**
 * 排查输出差异：开启、批大小 1，再用环境变量关掉指定补丁（skip 为空表示一个都不关），只合成 zh 一句。
 * 对照是同一参数下“关闭”的结果。
 * greedy 为真时用 top_k=1：采样没有随机性，两边的差别只来自数值误差；不然极小的误差也会让随机采样走上另一条路。
 */
async function ablate(skip: string, greedy: boolean): Promise<void> {
  const tag = greedy ? 'greedy' : 'sample'
  console.log(`\n== 排查：${greedy ? '贪心解码（top_k=1）' : '随机采样'}，开启、批大小 1，关掉补丁 [${skip}] ==`)
  const params: Record<string, unknown> = greedy ? { seed: SEED, top_k: 1 } : { seed: SEED }
  const baseline = join(root, `quick-off-${tag}`, 'out', 'zh.wav')
  if (!existsSync(baseline)) await quickRun('off', `quick-off-${tag}`, {}, params)
  const key = skip.replace(/[^a-z]/gi, '') || 'none'
  const file = await quickRun('on1', `quick-on1-${tag}-skip-${key}`, skip ? { CYRANO_GSV_OPTIMIZE_SKIP: skip } : {}, params)
  const diff = compare(pcm(baseline), pcm(file))
  console.log(
    `  zh：样本数 ${diff.samplesA}/${diff.samplesB}，逐样本相同 ${(diff.identicalRatio * 100).toFixed(2)}%，最大绝对差 ${diff.maxAbs.toExponential(2)}，信噪比 ${diff.snrDb === Infinity ? '无穷（完全一致）' : `${diff.snrDb.toFixed(1)} dB`}`,
  )
}

// ---------------------------------------------------------------- 一致性

function compare(a: Float32Array, b: Float32Array) {
  const length = Math.min(a.length, b.length)
  let maxAbs = 0
  let sumSquare = 0
  let sumSignal = 0
  let identical = 0
  for (let i = 0; i < length; i++) {
    const diff = Math.abs(a[i]! - b[i]!)
    if (diff === 0) identical++
    if (diff > maxAbs) maxAbs = diff
    sumSquare += diff * diff
    sumSignal += a[i]! * a[i]!
  }
  const rmse = Math.sqrt(sumSquare / length)
  const rms = Math.sqrt(sumSignal / length)
  return {
    samplesA: a.length,
    samplesB: b.length,
    identicalRatio: identical / length,
    maxAbs,
    rmse,
    snrDb: sumSquare === 0 ? Infinity : 10 * Math.log10(sumSignal / sumSquare),
    rms,
  }
}

// ---------------------------------------------------------------- BERT 截层

async function bertCheck(): Promise<void> {
  console.log('\n== BERT 截层与原版逐元素比较 ==')
  await stopLeftoverService()
  const dir = '/tmp/cyrano-optimize-check'
  await dockerExec('mkdir', '-p', dir)
  await run('docker', ['cp', join(repoRoot, 'packages/plugins/gsv-optimize/scripts/sitecustomize.py'), `${container}:${dir}/sitecustomize.py`])
  await run('docker', ['cp', join(repoRoot, 'e2e/gsv-optimize-bert-check.py'), `${container}:${dir}/check.py`])
  try {
    const out = await dockerExec(
      '/opt/cyrano/envs/gsv/python/bin/python',
      '-I',
      `${dir}/check.py`,
      `${dir}/sitecustomize.py`,
      '/opt/cyrano/envs/gsv/root/GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large',
    )
    const last = out.trim().split('\n').pop()!
    console.log(`  ${last}`)
    const data = JSON.parse(last) as { transformers: string; results: Array<{ device: string; equal: boolean[]; layers_full: number; layers_after: number; truncated_flag: boolean; max_abs_diff: number }> }
    console.log(`  transformers ${data.transformers}，add_pooling_layer=False 加载成功`)
    for (const item of data.results) {
      check(item.truncated_flag && item.layers_after === item.layers_full - 2, `${item.device}：BERT 从 ${item.layers_full} 层截到 ${item.layers_after} 层`)
      check(item.equal.every(Boolean), `${item.device}：截层后特征与原版 torch.equal 逐元素一致（最大差 ${item.max_abs_diff}）`)
    }
  } finally {
    await dockerExec('rm', '-rf', dir).catch(() => undefined)
  }
}

// ---------------------------------------------------------------- 主流程

mkdirSync(root, { recursive: true })

// 分段跑时，之前几段的结果要留着：先读已有的结果文件，再按这次跑的几段覆盖。
const resultsFile = join(root, 'results.json')
const results: Partial<Record<PhaseName, PhaseResult>> = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : {}
if (args.skip) {
  await ablate(args.skip === 'none' ? '' : args.skip, Boolean(args.greedy))
} else if (!args['bert-only']) {
  const wanted = args.phases!.split(',').map((item) => item.trim()) as PhaseName[]
  for (const phase of wanted) {
    if (!(phase in phaseConfig)) throw new Error(`没有这种配置：${phase}`)
    results[phase] = await runPhase(phase, phase === 'off' || phase === 'on4')
  }

  console.log('\n== 对比 ==')
  const table = (['off', 'on1', 'on4'] as PhaseName[]).flatMap((name) => (results[name] ? [results[name]!] : []))
  const row = (label: string, pick: (r: PhaseResult) => string | number) => console.log(`  ${label.padEnd(18)}${table.map((r) => String(pick(r)).padEnd(14)).join('')}`)
  console.log(`  ${''.padEnd(18)}${table.map((r) => r.phase.padEnd(14)).join('')}`)
  row('冷启动(秒)', (r) => sec(r.startMs))
  row('到首段音频(秒)', (r) => sec(r.firstAudioMs))
  for (const name of ['zh', 'ja', 'long']) row(`合成 ${name}(秒)`, (r) => sec(r.synth.find((s) => s.name === name)!.ms))
  row('long 再次(秒)', (r) => sec(r.warmLongMs))
  row('启动后显存(MiB)', (r) => mib(r.residentAfterStart))
  row('空闲显存(MiB)', (r) => mib(r.residentIdle))
  row('合成峰值 long', (r) => mib(r.synth.find((s) => s.name === 'long')!.peak))
  row('换模型峰值', (r) => mib(r.switchPeak.toPlus))
  row('换回峰值', (r) => mib(r.switchPeak.backToPro))

  // 一致性：关闭对开启且批大小 1。
  const off = results.off
  const on1 = results.on1
  if (off && on1) {
    console.log('\n== 一致性：插件关闭 对 开启且批大小 1（同一种子）==')
    for (const item of texts) {
      const a = pcm(off.synth.find((s) => s.name === item.name)!.file)
      const b = pcm(on1.synth.find((s) => s.name === item.name)!.file)
      const diff = compare(a, b)
      const same = off.synth.find((s) => s.name === item.name)!.digest === on1.synth.find((s) => s.name === item.name)!.digest
      console.log(
        `  ${item.name}：字节完全相同=${same}，样本数 ${diff.samplesA}/${diff.samplesB}，逐样本相同 ${(diff.identicalRatio * 100).toFixed(2)}%，最大绝对差 ${diff.maxAbs.toExponential(2)}，均方根差 ${diff.rmse.toExponential(2)}，信噪比 ${diff.snrDb === Infinity ? '无穷（完全一致）' : `${diff.snrDb.toFixed(1)} dB`}`,
      )
      // 阈值 30 dB：同一种子下，两条路径只差半精度计算误差时，信噪比实测在 33 到 40 dB；
      // 取 30 dB 留出余量，低于它说明两条路径已走到不同的语义序列，不是噪声。
      check(same || diff.snrDb >= 30, `${item.name}：关闭与批大小 1 的信噪比不低于 30 dB`)
    }
    // 各项补丁的合计效果：合成之后空闲时，开启的常驻显存应明显低于关闭（含补丁 b 把 GPT 搬走）。
    check(on1.residentIdle < off.residentIdle - 300, `空闲显存：开启批大小 1 为 ${mib(on1.residentIdle)} MiB，比关闭的 ${mib(off.residentIdle)} MiB 少 300 MiB 以上`)
    const plusDiff = compare(pcm(off.synth.find((s) => s.name === 'plus-zh')!.file), pcm(on1.synth.find((s) => s.name === 'plus-zh')!.file))
    console.log(`  plus-zh（v2ProPlus）：信噪比 ${plusDiff.snrDb === Infinity ? '无穷（完全一致）' : `${plusDiff.snrDb.toFixed(1)} dB`}，最大绝对差 ${plusDiff.maxAbs.toExponential(2)}`)
  }
  writeFileSync(join(root, 'results.json'), JSON.stringify(results, null, 2))
}

if (args.bert || args['bert-only']) await bertCheck()

console.log(`\n通过 ${passed} 项，未通过 ${failures.length} 项`)
for (const item of failures) console.log(`  未通过：${item}`)
process.exit(failures.length ? 1 : 0)
