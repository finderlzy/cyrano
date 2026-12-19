// 显卡检测：启动时判断显卡能不能用，并找出子进程需要补的驱动目录。
//
// 为什么要自己找驱动：有的机器（如 Kaggle）驱动库在系统库缓存之外的目录，
// 计算端起子进程又不带自己的 LD_LIBRARY_PATH，torch 就找不到驱动，默默用 CPU 跑。
// 所以这里找到驱动所在的目录，只把这一个目录加进子进程的 LD_LIBRARY_PATH；
// 不执行 ldconfig、不改系统，也不传计算端自己的整个 LD_LIBRARY_PATH（里面可能有会冲突的 CUDA 库）。
//
// 状态分两步得出：
// 一、同步判断设备和驱动：没有设备是 none，有设备找不到驱动是 driver_missing；
// 二、找到驱动后，在后台用环境里的 torch 试一下，结果出来之前是 checking，不拖慢计算端起来。
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { environmentHealth, processEnv, type EnvironmentSpec } from './environments'
import type { GpuStatus } from './protocol'

const LIBRARY = 'libcuda.so.1'

// 系统库缓存和配置文件都找不到时，依次看的常见位置。
const COMMON_DIRS = ['/usr/local/nvidia/lib64', '/usr/local/nvidia/lib', '/usr/lib/x86_64-linux-gnu', '/usr/lib64', '/usr/lib/wsl/lib']

/** 检查 torch 能不能用显卡的结果。noTorch 表示这份环境里没有 torch，换下一份试。 */
export type TorchCheck = { noTorch: true } | { ok: true } | { ok: false; reason: string }

export interface GpuDetectOptions {
  /** 指定的驱动目录（CYRANO_COMPUTE_DRIVER_DIR）：给了就只看这里。 */
  driverDir?: string
  /** 文件系统的根，默认 /；测试时换成临时目录。 */
  root?: string
  /** 计算端自己的 LD_LIBRARY_PATH，默认取进程的。 */
  ldLibraryPath?: string
  /** 读系统库缓存（ldconfig -p 的输出），读不到就抛错或给空串。 */
  ldconfig?: () => Promise<string>
  /** 用某份环境的解释器和环境变量检查 torch；默认真的跑一段 Python。 */
  check?: (python: string, env: Record<string, string>) => Promise<TorchCheck>
  /** 检查最多等多久，毫秒，默认 60 秒。 */
  checkTimeoutMs?: number
}

export interface GpuDetection {
  /** 现在的状态。 */
  status(): GpuStatus
  /** 要补进子进程 LD_LIBRARY_PATH 的驱动目录；系统自己找得到或没找到驱动时为 null。 */
  driverDir(): string | null
  /** 检查做完（不论结果）后兑现；没有后台检查时马上兑现。 */
  settled: Promise<void>
}

function defaultLdconfig(): Promise<string> {
  const run = (command: string) =>
    new Promise<string>((resolve, reject) =>
      execFile(command, ['-p'], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
    )
  return run('ldconfig').catch(() => run('/sbin/ldconfig'))
}

// 系统库缓存里的 libcuda.so.1：只认本机架构的那行，且文件还在（缓存可能是旧的）。
function inCache(output: string, at: (path: string) => string): boolean {
  for (const line of output.split('\n')) {
    const text = line.trim()
    if (!text.startsWith(`${LIBRARY} `)) continue
    if (!/x86-64|aarch64/i.test(text)) continue
    const target = text.split('=>')[1]?.trim()
    if (target && existsSync(at(target))) return true
  }
  return false
}

// ld.so.conf.d 里列出的目录。include 只支持文件名里的 *。
function configuredDirs(at: (path: string) => string): string[] {
  const dirs: string[] = []
  const include = (pattern: string, depth: number) => {
    if (depth >= 3) return
    const full = pattern.startsWith('/') ? pattern : join('/etc', pattern)
    const folder = dirname(full)
    const escaped = basename(full).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    const matcher = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
    let names: string[]
    try {
      names = readdirSync(at(folder)).filter((name) => matcher.test(name)).sort()
    } catch {
      return
    }
    for (const name of names) readFile(join(folder, name), depth)
  }
  const readFile = (file: string, depth: number) => {
    let text: string
    try {
      text = readFileSync(at(file), 'utf8')
    } catch {
      return
    }
    for (const raw of text.split('\n')) {
      const line = raw.replace(/#.*/, '').trim()
      if (/^include\s/.test(line)) include(line.slice('include'.length).trim(), depth + 1)
      else if (line.startsWith('/')) dirs.push(line)
    }
  }
  include('/etc/ld.so.conf.d/*.conf', 0)
  return dirs
}

/**
 * 找驱动：返回 { found, dir }。
 * dir 是要补进子进程 LD_LIBRARY_PATH 的目录，系统库缓存里已有时为 null。
 */
export async function findDriver(options: GpuDetectOptions = {}): Promise<{ found: boolean; dir: string | null; reason: string | null }> {
  const root = options.root ?? '/'
  const at = (path: string) => join(root, path)
  const has = (dir: string) => existsSync(join(at(dir), LIBRARY))

  if (options.driverDir) {
    if (has(options.driverDir)) return { found: true, dir: options.driverDir, reason: null }
    return { found: false, dir: null, reason: `指定的目录里没有驱动：${options.driverDir}` }
  }

  const output = await (options.ldconfig ?? defaultLdconfig)().catch(() => '')
  if (inCache(output, at)) return { found: true, dir: null, reason: null }

  const own = (options.ldLibraryPath ?? process.env.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of [...configuredDirs(at), ...own, ...COMMON_DIRS]) {
    if (has(dir)) return { found: true, dir, reason: null }
  }
  return { found: false, dir: null, reason: null }
}

// torch 的算力表里有没有这张卡能用的：同一代里不高于它的 sm_XY，或不高于它的 compute_XY（可即时编译）。
export function archSupported(capability: [number, number], archList: string[]): boolean {
  const [major, minor] = capability
  const value = major * 10 + minor
  return archList.some((arch) => {
    const number = Number(/\d+/.exec(arch)?.[0])
    if (!Number.isFinite(number)) return false
    if (arch.startsWith('sm_')) return Math.floor(number / 10) === major && number <= value
    if (arch.startsWith('compute_')) return number <= value
    return false
  })
}

// 在 Python 里只收集事实，判断放在这边，方便测试。
const CHECK_SCRIPT = `
import json, warnings
try:
    import torch
except Exception as error:
    print(json.dumps({"torch": False, "error": str(error)}))
    raise SystemExit(0)
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    available = bool(torch.cuda.is_available())
out = {"torch": True, "version": torch.__version__, "available": available, "warnings": [str(item.message) for item in caught][:3]}
if available:
    out["name"] = torch.cuda.get_device_name(0)
    out["capability"] = list(torch.cuda.get_device_capability(0))
    out["archs"] = list(torch.cuda.get_arch_list())
print(json.dumps(out))
`

/** 把 Python 收集的事实判断成结果。 */
export function judgeTorch(facts: any): TorchCheck {
  if (!facts?.torch) return { noTorch: true }
  if (!facts.available) {
    const detail = Array.isArray(facts.warnings) && facts.warnings.length ? `：${String(facts.warnings[0]).split('\n')[0]}` : ''
    return { ok: false, reason: `torch ${facts.version} 用不了显卡，可能是驱动版本太低或驱动没装好${detail}` }
  }
  const [major, minor] = facts.capability as [number, number]
  if (!archSupported([major, minor], facts.archs ?? [])) {
    return {
      ok: false,
      reason: `显卡 ${facts.name}（算力 ${major}.${minor}）太老，torch ${facts.version} 不支持；它支持的是 ${(facts.archs ?? []).join('、')}`,
    }
  }
  return { ok: true }
}

function runPython(python: string, env: Record<string, string>, timeoutMs: number): Promise<TorchCheck> {
  const cwd = mkdtempSync(join(tmpdir(), 'cyrano-gpu-'))
  return new Promise<TorchCheck>((resolve) => {
    execFile(python, ['-s', '-c', CHECK_SCRIPT], { env, cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      rmSync(cwd, { recursive: true, force: true })
      if (error) {
        const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed
        const detail = killed ? `超过 ${Math.round(timeoutMs / 1000)} 秒没有结果` : stderr.trim().split('\n').pop() || error.message
        return resolve({ ok: false, reason: `检查显卡时出错：${detail}` })
      }
      try {
        resolve(judgeTorch(JSON.parse(stdout.trim().split('\n').pop() ?? '')))
      } catch {
        resolve({ ok: false, reason: `检查显卡时得到看不懂的结果：${stdout.trim().slice(0, 200)}` })
      }
    })
  })
}

/**
 * 判断显卡状态。override 给了（CYRANO_COMPUTE_GPU 的 1 或 0）就直接按它来，不检查。
 * 不会抛错：任何检查上的意外都落成状态。
 */
export function detectGpu(
  environments: Record<string, EnvironmentSpec>,
  options: GpuDetectOptions & { override?: boolean } = {},
): GpuDetection {
  const root = options.root ?? '/'
  let current: GpuStatus = { state: 'checking', driverDir: null, reason: null }
  let extraDir: string | null = null
  const set = (status: GpuStatus) => void (current = status)

  const run = async (): Promise<void> => {
    if (options.override === false) return set({ state: 'none', driverDir: null, reason: '已设为不用显卡' })
    if (options.override === true) {
      extraDir = (await findDriver(options)).dir
      return set({ state: 'ready', driverDir: extraDir, reason: null })
    }
    // WSL2 不建 /dev/nvidia*，显卡以 /dev/dxg 暴露；只认前者会把 WSL2 误判成没有显卡，悄悄退回 CPU。
    const device = ['/dev/nvidia0', '/dev/nvidiactl', '/dev/dxg'].some((path) => existsSync(join(root, path)))
    if (!device) return set({ state: 'none', driverDir: null, reason: null })

    const found = await findDriver(options)
    if (!found.found) return set({ state: 'driver_missing', driverDir: null, reason: found.reason })
    extraDir = found.dir
    set({ state: 'checking', driverDir: extraDir, reason: null })
    await verify(extraDir)
  }

  // 找一份可用且有 torch 的环境，用子进程会拿到的那套变量试。
  const verify = async (dir: string | null): Promise<void> => {
    const check = options.check ?? ((python, env) => runPython(python, env, options.checkTimeoutMs ?? 60_000))
    for (const spec of Object.values(environments)) {
      if (!environmentHealth(spec).available) continue
      const { env } = processEnv(spec, { home: tmpdir(), tmp: tmpdir(), driverDir: dir })
      const result = await check(spec.python, env).catch((error): TorchCheck => ({ ok: false, reason: `检查显卡时出错：${(error as Error).message}` }))
      if ('noTorch' in result) continue
      return set(result.ok ? { state: 'ready', driverDir: dir, reason: null } : { state: 'unusable', driverDir: dir, reason: result.reason })
    }
    // 没有环境带 torch：没有可以拿来试的，也就没有什么会用到显卡，按能用算。
    set({ state: 'ready', driverDir: dir, reason: null })
  }

  const settled = run().catch((error) => set({ state: 'unusable', driverDir: extraDir, reason: `检查显卡时出错：${(error as Error).message}` }))
  return { status: () => current, driverDir: () => extraDir, settled }
}
