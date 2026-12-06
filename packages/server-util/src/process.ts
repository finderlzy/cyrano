// 共享的子进程管理：隔离用户环境、整组启停、宿主消失时不留残余。
// 环境插件装依赖、GSV 适配插件跑推理服务和脚本，都从这里起子进程。
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// ---- 进程环境 ----

// 固定一套系统路径。用户 PATH 里可能有自己的 conda、pyenv，一律不带进去。
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

// 这些变量会让 Python 或动态链接器跑到用户环境里。
const DROP_PREFIXES = ['CONDA_', 'MAMBA_', 'MICROMAMBA_', 'PIP_']
const DROP_KEYS = [
  'CONDARC',
  'MAMBARC',
  'PYTHONUSERBASE',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'VIRTUAL_ENV',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'PKG_CONFIG_PATH',
  'CMAKE_PREFIX_PATH',
]

/**
 * 构造子进程环境。base 通常是 process.env。
 * binDir 是 Cyrano 环境的 bin 目录，放在 PATH 最前面。
 * extra 里值为 undefined 的键会被删掉。
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  binDir: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (DROP_KEYS.includes(key)) continue
    if (DROP_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
    env[key] = value
  }
  env.PATH = `${binDir}:${SYSTEM_PATH}`
  // 不让 Python 读用户级 site-packages，也不让 pip 往用户目录装。
  env.PYTHONNOUSERSITE = '1'
  env.PYTHONUNBUFFERED = '1'
  // 指向空设备，pip 就不会去读 ~/.config/pip、~/.pip 等任何用户级配置。
  env.PIP_CONFIG_FILE = '/dev/null'
  env.PIP_DISABLE_PIP_VERSION_CHECK = '1'
  env.PIP_NO_INPUT = '1'
  env.PIP_RETRIES = '10'
  env.PIP_TIMEOUT = '60'

  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

// ---- 起进程 ----

/** 子进程出错。code 为 cancelled（被中止）或 command_failed（起不来或非零退出）。 */
export class ProcessError extends Error {
  readonly code: 'cancelled' | 'command_failed'
  readonly details: Record<string, unknown>

  constructor(code: ProcessError['code'], message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ProcessError'
    this.code = code
    this.details = details
  }
}

export interface SpawnOptions {
  cwd?: string
  env: Record<string, string | undefined>
  /** 每收到一行输出调用一次。 */
  onLine?: (line: string) => void
  /** 进程起来后立即调用，拿到进程号（也是进程组号）。 */
  onSpawn?: (pid: number) => void
  /** 收到中止信号就停止进程。 */
  signal?: AbortSignal
  /** 停止时等它自己退出多久，超时整组强制结束。默认五秒。 */
  graceMs?: number
  /** 输出最多保留多少字符，只留最后的部分。默认 1 MB。 */
  maxOutput?: number
}

export interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface ManagedProcess {
  readonly pid: number | undefined
  readonly running: boolean
  /** 进程退出（且整组已清掉）时兑现。 */
  readonly exited: Promise<ExitInfo>
  /** 起不来时的原因，例如命令不存在。 */
  readonly spawnError: Error | null
  /** 先请它自己退出，超时整组强制结束，等到退出为止。 */
  stop(graceMs?: number): Promise<ExitInfo>
  output(): { stdout: string; stderr: string }
}

// 看门的外壳。它做三件事：
// 一、把宿主给的标准输入转到 3 号，起一个后台小进程守着它；
//     宿主不论怎么消失，内核都会关掉这条管道，小进程读到结尾就把整组杀掉。
// 二、真正的命令用 exec 顶替外壳，进程号不变，信号和退出码都是它自己的。
// 三、真正的命令的标准输入是空的，也不继承 3 号。
const GUARD = 'exec 3<&0; (cat >/dev/null 2>&1; kill -KILL 0) <&3 >/dev/null 2>&1 & exec "$@" </dev/null 3<&-'

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return
  try {
    process.kill(-pid, signal)
  } catch {
    // 整组已经没了。
  }
}

function keepTail(text: string, max: number): string {
  return text.length > max ? text.slice(text.length - max) : text
}

/**
 * 起一个长期运行的子进程。它自成一个进程组，由看门外壳保证：
 * 进程结束、被停止、宿主被强制结束时，它派生的整组进程都不留下。
 */
export function spawnManaged(command: string, args: string[], options: SpawnOptions): ManagedProcess {
  const graceDefault = options.graceMs ?? 5000
  const maxOutput = options.maxOutput ?? 1024 * 1024
  let stdout = ''
  let stderr = ''
  let running = true
  let spawnError: Error | null = null

  const child: ChildProcess = spawn('/bin/sh', ['-c', GUARD, 'cyrano-guard', command, ...args], {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    // 单独一个进程组，停止时能把命令派生的子进程一起收掉。
    detached: true,
  })
  if (child.pid !== undefined) options.onSpawn?.(child.pid)

  const feed = (which: 'stdout' | 'stderr') => {
    let pending = ''
    return (chunk: Buffer) => {
      const text = chunk.toString()
      if (which === 'stdout') stdout = keepTail(stdout + text, maxOutput)
      else stderr = keepTail(stderr + text, maxOutput)
      if (!options.onLine) return
      pending += text
      const lines = pending.split(/\r?\n|\r/)
      pending = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) options.onLine(line)
    }
  }
  child.stdout!.on('data', feed('stdout'))
  child.stderr!.on('data', feed('stderr'))
  // 宿主这端写不进去不要紧，只是不能让它变成未捕获的异常。
  child.stdin!.on('error', () => undefined)

  const exited = new Promise<ExitInfo>((resolve) => {
    child.on('error', (error) => {
      spawnError = error
      running = false
      resolve({ code: null, signal: null })
    })
    child.on('exit', (code, signal) => {
      running = false
      // 组长退出了，组里剩下的（看门小进程、遗留的子进程）一起清掉，再关管道。
      killGroup(child.pid, 'SIGKILL')
      child.stdin!.destroy()
      // 等输出读完再兑现，调用方拿到的输出才完整。
      let pending = 2
      const done = () => {
        if (--pending === 0) resolve({ code, signal })
      }
      if (child.stdout!.readableEnded || child.stdout!.destroyed) done()
      else child.stdout!.once('close', done)
      if (child.stderr!.readableEnded || child.stderr!.destroyed) done()
      else child.stderr!.once('close', done)
    })
  })

  const stop = async (graceMs = graceDefault): Promise<ExitInfo> => {
    if (!running) return exited
    // 只请组长退出，让它按自己的方式收尾；组里其余进程等它退出后统一清掉。
    try {
      child.kill('SIGTERM')
    } catch {
      // 已经退出。
    }
    const timer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), graceMs)
    try {
      return await exited
    } finally {
      clearTimeout(timer)
    }
  }

  if (options.signal) {
    const onAbort = () => void stop()
    if (options.signal.aborted) onAbort()
    else {
      options.signal.addEventListener('abort', onAbort, { once: true })
      void exited.then(() => options.signal!.removeEventListener('abort', onAbort))
    }
  }

  return {
    get pid() {
      return child.pid
    },
    get running() {
      return running
    },
    get spawnError() {
      return spawnError
    },
    exited,
    stop,
    output: () => ({ stdout, stderr }),
  }
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** 运行一个命令并等它结束。非零退出抛 command_failed，被中止抛 cancelled。 */
export async function runManaged(
  command: string,
  args: string[],
  options: SpawnOptions & { allowFailure?: boolean },
): Promise<RunResult> {
  if (options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
  const child = spawnManaged(command, args, options)
  const exit = await child.exited
  const { stdout, stderr } = child.output()
  if (options.signal?.aborted) throw new ProcessError('cancelled', '已中止')
  if (child.spawnError) {
    const error = child.spawnError as NodeJS.ErrnoException
    throw new ProcessError('command_failed', `无法运行 ${command}：${error.message}`, {
      command,
      reason: error.code ?? error.message,
    })
  }
  const code = exit.code ?? -1
  if (code !== 0 && !options.allowFailure) {
    throw new ProcessError('command_failed', `命令失败（退出码 ${code}）：${command}`, {
      command,
      args,
      exitCode: code,
      stderr: stderr.slice(-4000),
    })
  }
  return { code, stdout, stderr }
}

// ---- 子进程登记 ----

interface ChildRecord {
  pid: number
  /** 进程启动时刻（系统时钟节拍数）。进程号可能被回收，靠它确认还是同一个进程。 */
  startTime: number
}

// /proc/<pid>/stat 里第 22 个字段。进程名在括号里，可能带空格，所以从最后一个右括号往后数。
function startTimeOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const value = Number(fields[19])
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

/**
 * 子进程登记：把起的进程组记在文件里。
 * 看门外壳失灵时的兜底：下一次启动读这份记录，把残留的进程组清掉。
 */
export class ChildRegistry {
  private chain: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  add(pid: number): Promise<void> {
    const startTime = startTimeOf(pid)
    if (startTime === null) return Promise.resolve()
    return this.update((records) => [...records.filter((item) => item.pid !== pid), { pid, startTime }])
  }

  remove(pid: number): Promise<void> {
    return this.update((records) => records.filter((item) => item.pid !== pid))
  }

  /** 清掉记录里仍然活着的进程组，返回清掉几个。 */
  async reap(): Promise<number> {
    let killed = 0
    for (const record of this.read()) {
      if (startTimeOf(record.pid) !== record.startTime) continue
      try {
        process.kill(-record.pid, 'SIGKILL')
        killed++
      } catch {
        // 已经退出了。
      }
    }
    await this.update(() => [])
    return killed
  }

  private read(): ChildRecord[] {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as ChildRecord[]
    } catch {
      return []
    }
  }

  // 串行写，避免两个命令同时结束时互相覆盖。
  private update(change: (records: ChildRecord[]) => ChildRecord[]): Promise<void> {
    this.chain = this.chain
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true })
        await writeFile(this.file, JSON.stringify(change(this.read())))
      })
      .catch(() => undefined)
    return this.chain
  }
}
