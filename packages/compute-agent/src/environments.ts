// 计算容器里的环境：每份环境是一个解释器加一个根目录，由镜像里的环境清单给出。
// 判断可用只看东西在不在，不跑任何脚本，所以随时可以问。
// 有的数据目录在启动时复制一份到容器里的固定位置，给只信任自己或 root 的文件的库用（见 EnvironmentSpec.copies）。
import { accessSync, constants, existsSync } from 'node:fs'
import { chmod, chown, cp, mkdir, readdir, rm } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import type { ModelSpec } from './models'
import type { EnvironmentHealth } from './protocol'

export interface EnvironmentSpec {
  /** 环境里的解释器。 */
  python: string
  /** 环境的根目录：自带脚本相对它，cwd 为 source 时在这里运行。 */
  root: string
  /** 这些文件（相对根目录）都在，才算可用。 */
  requires?: string[]
  /** 这份环境里的每个进程都带上的环境变量。 */
  vars?: Record<string, string>
  /** 加进模块搜索路径的目录，相对根目录。 */
  pythonPath?: string[]
  /**
   * 启动时复制到容器里固定位置的数据目录（from 复制到 to，都是绝对路径）。
   * 给只信任自己或 root 的文件的库用（如 NLTK）：本机开发时环境只读挂进来，属于宿主用户，容器里的 root 读它会被拒；
   * 复制出来的副本属于 root，放在库默认就会找的位置，不靠环境变量（GSV 的推理服务会改写 NLTK_DATA）。
   */
  copies?: Array<{ from: string; to: string }>
  /** 按需下载的模型（见 models.ts）：键是模型名。镜像里没有它们，用到时下到缓存卷。 */
  models?: Record<string, ModelSpec>
}

export function environmentHealth(spec: EnvironmentSpec | undefined): EnvironmentHealth {
  if (!spec) return { available: false, reason: '没有这份环境' }
  try {
    accessSync(spec.python, constants.X_OK)
  } catch {
    return { available: false, reason: `解释器不在或不能执行：python` }
  }
  const missing = (spec.requires ?? []).filter((file) => !existsSync(join(spec.root, file)))
  if (missing.length) return { available: false, reason: `缺少文件：${missing.join('、')}` }
  return { available: true, reason: null }
}

// 固定一套系统路径，环境的 bin 排在最前。不带入计算容器自己的其他设置。
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

// 显卡相关的变量要传下去，其余一律不带。
const PASS_THROUGH = ['CUDA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES', 'LANG', 'LC_ALL', 'TZ']

/** 起进程用的环境变量：系统部分、环境自带的、调用方给的，后者覆盖前者；显卡驱动目录并进 LD_LIBRARY_PATH。 */
export function processEnv(
  spec: EnvironmentSpec,
  options: { home: string; tmp: string; vars?: Record<string, string>; driverDir?: string | null },
): { env: Record<string, string>; visible: Record<string, string> } {
  const env: Record<string, string> = {}
  for (const key of PASS_THROUGH) if (process.env[key]) env[key] = process.env[key]!
  env.PATH = `${dirname(spec.python)}:${SYSTEM_PATH}`
  env.HOME = options.home
  env.TMPDIR = options.tmp
  env.PYTHONNOUSERSITE = '1'
  env.PYTHONUNBUFFERED = '1'
  // 环境是只读的，不往里写字节码缓存。
  env.PYTHONDONTWRITEBYTECODE = '1'
  env.LANG ??= 'C.UTF-8'
  // 常驻进程只在容器里的本机地址上，访问它不能走代理。
  env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1'

  const visible: Record<string, string> = { ...(spec.vars ?? {}) }
  if (spec.pythonPath?.length) visible.PYTHONPATH = spec.pythonPath.map((dir) => join(spec.root, dir)).join(delimiter)
  Object.assign(visible, options.vars ?? {})
  // 显卡驱动目录接在环境自己设的 LD_LIBRARY_PATH 后面（环境自带的库优先），不带计算端自己的。
  if (options.driverDir) {
    const own = (visible.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean)
    if (!own.includes(options.driverDir)) visible.LD_LIBRARY_PATH = [...own, options.driverDir].join(delimiter)
  }
  return { env: { ...env, ...visible }, visible }
}

// 所有者改成当前用户，目录 755、文件 644。
// 所有者要显式改：Node 复制文件时会尽量保留原所有者，root 复制出来的仍属于宿主用户。
async function makePrivate(path: string, isDir: boolean): Promise<void> {
  if (process.geteuid && process.getegid) await chown(path, process.geteuid(), process.getegid())
  await chmod(path, isDir ? 0o755 : 0o644)
  if (!isDir) return
  for (const entry of await readdir(path, { withFileTypes: true })) await makePrivate(join(path, entry.name), entry.isDirectory())
}

/**
 * 按各环境的 copies 复制数据目录，返回复制了哪些（to）。
 * 副本由当前进程新建、所有者改成当前用户（容器里是 root），符号链接跟到真文件再复制，
 * 所以副本里只有目录（755）和普通文件（644），别的账户写不了。目标已有的先删掉，每次启动重做。
 * 原目录不存在就跳过，复制失败记一条错误后跳过；原目录一律不改。
 */
export async function copyEnvironmentData(environments: Record<string, EnvironmentSpec>): Promise<string[]> {
  const copied: string[] = []
  for (const spec of Object.values(environments)) {
    for (const { from, to } of spec.copies ?? []) {
      if (!existsSync(from)) continue
      // 复制不成（如不是以 root 跑、写不了系统目录）只记下，不拦启动：只影响用到这份数据的功能。
      try {
        await rm(to, { recursive: true, force: true })
        await mkdir(dirname(to), { recursive: true })
        await cp(from, to, { recursive: true, dereference: true })
        await makePrivate(to, true)
        copied.push(to)
      } catch (error) {
        console.error(`复制 ${from} 到 ${to} 失败：${(error as Error).message}`)
      }
    }
  }
  return copied
}
