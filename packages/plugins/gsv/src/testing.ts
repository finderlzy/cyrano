// 测试用的 GSV 替身和检查工具。
// 替身是计算容器里的环境：GSV 环境和清洗环境的 python 都是它，GSV 源码目录是一套假的。
// 计算容器程序本身是真的（同进程里起），所以测试走的是和生产完全相同的计算端、文件传输、起停和清理路径，
// 只是对面不是真的 GSV。
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startAgent, type Agent, type EnvironmentSpec, type ModelSpec } from '@cyrano/compute-agent'
import type { GsvModel } from '@cyrano/shared'
import type { MediaTools } from '@cyrano/server-util/media'
import { pluginAsset } from '@cyrano/server-util'
import { installFakeMedia } from '@cyrano/server-util/testing'
import { ResourceRegistry } from '@cyrano/plugin-compute'

const fakePython = fileURLToPath(new URL('../testing/fake-python.mjs', import.meta.url))

export interface FakeGsvBehaviour {
  /** 启动要多久才开始监听。 */
  startupMs?: number
  /** 启动时直接崩掉。 */
  crashOnStart?: boolean
  /** 不理会退出请求，只能被强制结束。 */
  ignoreTerm?: boolean
  /** 训练每一轮要多久，毫秒，默认 20。 */
  epochMs?: number
  /** 这个脚本（按文件名）一跑就失败，例如 s2_train.py。 */
  failScript?: string
  /** failScript 失败时输出的原因，默认是“脚本名 failed (fake)”；用来造显存不够、磁盘满这类可识别的原因。 */
  failMessage?: string
  /** 合成文本里带 [fail] 时，推理服务回的 Exception 原因，默认 fake failure。 */
  ttsFailException?: string
  /** 清洗脚本的输入里有这些文件（按脚本名）就失败，用来造“某一份素材出错”，例如 { 'dereverb.py': ['2.wav'] }。 */
  failFiles?: Record<string, string[]>
  /** 别的插件的替身脚本读的设置，原样存着。 */
  [key: string]: unknown
}

// 特征提取和训练要用到的 GSV 文件：替身只看它们在不在，内容无所谓。
// 位置与真实 GSV 一致，所以测试也能查出路径写错。
const FAKE_GSV_FILES = [
  'GPT_SoVITS/prepare_datasets/1-get-text.py',
  'GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py',
  'GPT_SoVITS/prepare_datasets/2-get-sv.py',
  'GPT_SoVITS/prepare_datasets/3-get-semantic.py',
  'GPT_SoVITS/s1_train.py',
  'GPT_SoVITS/s2_train.py',
  'GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large/config.json',
  'GPT_SoVITS/pretrained_models/chinese-hubert-base/config.json',
  'GPT_SoVITS/pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt',
  'GPT_SoVITS/pretrained_models/s1v3.ckpt',
  'GPT_SoVITS/pretrained_models/v2Pro/s2Gv2Pro.pth',
  'GPT_SoVITS/pretrained_models/v2Pro/s2Dv2Pro.pth',
  'GPT_SoVITS/pretrained_models/v2Pro/s2Gv2ProPlus.pth',
  'GPT_SoVITS/pretrained_models/v2Pro/s2Dv2ProPlus.pth',
]

// 训练配置的模板，字段与真实模板同形，只留替身和适配插件用得到的。
// 语言模型的模板真实是 YAML，这里写成 JSON（JSON 也是合法的 YAML）。
function fakeS2Template(version: string) {
  return {
    train: { log_interval: 100, epochs: 100, batch_size: 32, fp16_run: true, text_low_lr_rate: 0.4, grad_ckpt: false },
    data: { exp_dir: '', sampling_rate: 32000 },
    model: { version },
    s2_ckpt_dir: '',
    content_module: 'cnhubert',
  }
}
const fakeS1Template = {
  train: { seed: 1234, epochs: 20, batch_size: 8, save_every_n_epoch: 1, precision: '16-mixed' },
  data: { max_sec: 54 },
  model: { phoneme_vocab_size: 732 },
}

/** 在 root 下放一套假的运行环境和 GSV 源码，布局与宿主的运行目录一致。 */
export function installFakeGsv(root: string, behaviour: FakeGsvBehaviour = {}): void {
  const bin = join(root, 'env', 'bin')
  mkdirSync(bin, { recursive: true })
  const gsv = join(root, 'gsv')
  // 替身靠这个变量找到 GSV 目录：插件脚本的工作目录不一定是它。
  writeFileSync(
    join(bin, 'python'),
    `#!/bin/sh\nCYRANO_FAKE_GSV=${JSON.stringify(gsv)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePython)} "$@"\n`,
  )
  chmodSync(join(bin, 'python'), 0o755)
  mkdirSync(join(gsv, 'GPT_SoVITS'), { recursive: true })
  writeFileSync(join(gsv, 'api_v2.py'), '# fake GSV\n')
  for (const file of FAKE_GSV_FILES) {
    mkdirSync(dirname(join(gsv, file)), { recursive: true })
    writeFileSync(join(gsv, file), '# fake\n')
  }
  mkdirSync(join(gsv, 'GPT_SoVITS', 'configs'), { recursive: true })
  for (const version of ['v2Pro', 'v2ProPlus']) {
    writeFileSync(join(gsv, 'GPT_SoVITS', 'configs', `s2${version}.json`), JSON.stringify(fakeS2Template(version)))
  }
  writeFileSync(join(gsv, 'GPT_SoVITS', 'configs', 's1longer-v2.yaml'), JSON.stringify(fakeS1Template))
  setFakeGsvBehaviour(root, behaviour)
}

/**
 * 给插件自带的脚本装一个替身：之后按文件名运行这个脚本时，改为执行 module 的默认导出。
 * module 是 .mjs 文件的绝对路径，默认导出 (args: string[]) => void | Promise<void>，
 * 工作目录和环境变量与真实运行时相同，退出码由它自己决定（抛错算失败）。
 */
export function installFakeScript(root: string, script: string, module: string): void {
  const dir = join(root, 'gsv', 'fake-scripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${script}.mjs`), `export { default } from ${JSON.stringify(module)}\nexport * from ${JSON.stringify(module)}\n`)
}

/** 替身记下的每一次脚本运行：脚本文件名、参数，以及特征提取和训练用到的环境变量。 */
export interface FakeCall {
  script: string
  args: string[]
  env: Record<string, string>
  cwd: string
  /** 清洗脚本这次收到的输入文件名，按文件名排序。 */
  inputs?: string[]
  /** 训练清单（inp_text）的内容。 */
  list?: string
  /** --config 或 --config_file 指向的配置的内容。 */
  config?: any
}

/** 替身收到的每一次换权重调用（/set_gpt_weights、/set_sovits_weights），按先后。 */
export function readFakeSwitches(root: string): Array<{ which: 'gpt' | 'sovits'; path: string }> {
  const file = join(root, 'gsv', 'fake-switch.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

/** 替身收到的每一次合成请求（只记在 ttsWav 模式下），按先后。 */
export function readFakeTtsRequests(root: string): Array<Record<string, unknown>> {
  const file = join(root, 'gsv', 'fake-tts.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

export function readFakeCalls(root: string): FakeCall[] {
  const file = join(root, 'gsv', 'fake-calls.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall)
}

export function setFakeGsvBehaviour(root: string, behaviour: FakeGsvBehaviour): void {
  writeFileSync(join(root, 'gsv', 'fake-gsv.json'), JSON.stringify(behaviour))
}

/** 改替身的一部分设置，其余保留。 */
export function updateFakeGsvBehaviour(root: string, patch: Partial<FakeGsvBehaviour>): void {
  const file = join(root, 'gsv', 'fake-gsv.json')
  const current = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as FakeGsvBehaviour) : {}
  setFakeGsvBehaviour(root, { ...current, ...patch })
}

export interface FakeModelOptions {
  /** 声学模型的版本，默认 v2Pro。 */
  version?: string
  /** 语言模型属于哪一代，默认按声学模型推出。 */
  gptFamily?: string
  /** 换上这对权重要多久，用来拉长切换、暴露并发问题。 */
  loadMs?: number
  /** 换不上。 */
  broken?: boolean
}

/** 写一对假权重。替身认得它们。 */
export function writeFakeModel(dir: string, name: string, options: FakeModelOptions = {}): GsvModel {
  mkdirSync(dir, { recursive: true })
  const version = options.version ?? 'v2Pro'
  const gptPath = join(dir, `${name}.ckpt`)
  const sovitsPath = join(dir, `${name}.pth`)
  const common = { loadMs: options.loadMs, broken: options.broken }
  writeFileSync(
    gptPath,
    JSON.stringify({ kind: 'gpt', family: options.gptFamily ?? (version === 'v1' ? 'v1' : 'v2'), ...common }),
  )
  writeFileSync(sovitsPath, JSON.stringify({ kind: 'sovits', version, ...common }))
  return { gptPath, sovitsPath, label: name }
}

/** 替身合成出的“音频”里写着合成时装着哪对权重。 */
export function readFakeAudio(audio: Buffer): { gpt: string; sovits: string; request: Record<string, unknown> } {
  return JSON.parse(audio.subarray(4).toString())
}

export interface ProcessInfo {
  pid: number
  cmdline: string
  cwd: string
}

/**
 * 找出所有“属于”这个目录的进程：命令行里带着它，或者工作目录在它下面。
 * 用来判断是否留下了残余进程。不含本进程。
 */
export function processesUnder(root: string): ProcessInfo[] {
  const result: ProcessInfo[] = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // 僵尸进程已经退出，只是还没被收走。
      if (stat.slice(stat.lastIndexOf(')') + 2)[0] === 'Z') continue
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim()
      let cwd = ''
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`)
      } catch {
        // 别人的进程读不到工作目录。
      }
      if (cmdline.includes(root) || cwd === root || cwd.startsWith(`${root}/`)) {
        result.push({ pid, cmdline, cwd })
      }
    } catch {
      // 进程刚好退出。
    }
  }
  return result
}

/** 等到这个目录下没有任何进程，超时抛错并列出剩下的。 */
export async function waitNoProcessesUnder(root: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    const left = processesUnder(root)
    if (!left.length) return
    if (Date.now() > deadline) {
      throw new Error(`残留进程：${left.map((item) => `${item.pid} ${item.cmdline}`).join('；')}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * 一份环境的按需下载模型：名字、分组、来源照真实的清单，文件已经在环境根目录里（缺的补一个字节的），
 * 大小按实际的写，所以任务要模型时判断为已就绪，测试不碰网络。
 */
function fakeModels(plugin: string, root: string): Record<string, ModelSpec> {
  const definition = JSON.parse(readFileSync(pluginAsset(plugin, 'environment.json'), 'utf8')) as {
    models: Array<{ name: string; path: string; into?: string; file?: boolean }>
  }
  const locks = JSON.parse(readFileSync(pluginAsset(plugin, 'models.lock.json'), 'utf8')) as Record<string, any>
  const models: Record<string, ModelSpec> = {}
  for (const model of definition.models.filter((item) => item.into !== 'python')) {
    const lock = locks[model.name]
    const files = lock.files.map((file: { path: string }) => {
      const path = model.file ? join(root, model.path) : join(root, model.path, file.path)
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, 'x')
      }
      return { path: file.path, size: readFileSync(path).length, sha256: '0'.repeat(64) }
    })
    models[model.name] = { title: lock.title ?? model.name, path: model.path, ...(model.file ? { file: true } : {}), sources: lock.sources, groups: lock.groups, files }
  }
  return models
}

/** 替身环境在计算容器里的样子：GSV、清洗和 RVC 环境彼此独立。 */
export function fakeComputeEnvironments(root: string): Record<string, EnvironmentSpec> {
  const python = join(root, 'env', 'bin', 'python')
  const clean = join(root, 'clean-env')
  const rvc = join(root, 'rvc-env')
  mkdirSync(join(clean, 'models'), { recursive: true })
  mkdirSync(rvc, { recursive: true })
  return {
    gsv: { python, root: join(root, 'gsv'), requires: ['api_v2.py'], models: fakeModels('gsv', join(root, 'gsv')) },
    clean: { python, root: clean, vars: { CYRANO_MODELS: join(clean, 'models') }, models: fakeModels('dataset', clean) },
    rvc: { python, root: rvc, models: fakeModels('rvc', rvc) },
  }
}

export interface FakeCompute {
  agent: Agent
  url: string
  /** 交给 createBuiltinPlugins 的选项：计算端指向这个计算容器，ffmpeg 换成替身。 */
  builtins: { compute: { url: string; pollMs: number }; media: MediaTools }
  close(): Promise<void>
}

/**
 * 起一个计算容器程序，环境用 installFakeGsv 放好的替身。工作目录和模型缓存在 root/compute 下。
 * 宿主的用户数据目录不在里面，脚本拿到的都是计算容器这一侧的路径。
 */
export async function startFakeCompute(
  root: string,
  options: { gpu?: boolean; environments?: Record<string, EnvironmentSpec>; port?: number; workspaceTtlMs?: number; token?: string } = {},
): Promise<FakeCompute> {
  const agent = await startAgent({
    host: '127.0.0.1',
    port: options.port ?? 0,
    workDir: join(root, 'compute', 'work'),
    cacheDir: join(root, 'compute', 'cache'),
    environments: options.environments ?? fakeComputeEnvironments(root),
    gpu: options.gpu ?? true,
    idleSweepMs: 50,
    stopGraceMs: 2000,
    workspaceTtlMs: options.workspaceTtlMs,
    token: options.token,
  })
  return {
    agent,
    url: agent.url,
    // 设了口令，地址就写成“地址#口令”，和用户在设置页填的一样。
    builtins: { compute: { url: options.token ? `${agent.url}#${options.token}` : agent.url, pollMs: 100 }, media: installFakeMedia(join(root, 'fake-media')) },
    close: () => agent.close(),
  }
}

/**
 * 计算容器那一侧的文件是不是宿主上这份文件传过去的：路径不在宿主的用户数据目录里，内容一样。
 * 用来检查交给 GSV 的是传过去的文件，而不是宿主的路径。
 */
export function isTransferredCopy(remote: string, local: string, hostDataDir: string): boolean {
  return !remote.startsWith(hostDataDir) && existsSync(remote) && readFileSync(remote).equals(readFileSync(local))
}

/**
 * 给计算端替身用的资源租约：不起定时器，对账时计算端上什么也没有。
 * 替身对象要有 resources 字段，GSV 起推理服务、训练时都要经它登记。
 */
export function fakeResources(): ResourceRegistry {
  return new ResourceRegistry({
    timers: false,
    probe: {
      services: async () => [],
      stopService: async () => undefined,
      workspaces: async () => [],
      deleteWorkspace: async () => undefined,
    },
  })
}
