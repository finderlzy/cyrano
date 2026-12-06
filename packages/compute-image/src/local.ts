// 本机材料的位置：都在仓库根目录的 .cache/ 下（不进版本库），按用途分文件夹，计算容器的命令行默认取这里。
//
// 工作树共用主仓库的那一份：仓库根目录按 git 的共用目录找，
// 不看当前工作目录（pnpm --filter 会把它换成包目录），也不看本文件在哪个工作树里。
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在的仓库（工作树）的根目录。 */
const ownRepo = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

/**
 * 主仓库的根目录：从 from 起找 git 的共用目录，取它的上一级；
 * 在工作树里也得到主仓库。不在 git 仓库里（或没装 git）时就用 from。
 */
export function repoRoot(from = ownRepo): string {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: from,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return dirname(common)
  } catch {
    return from
  }
}

/** .cache/ 下各样材料的位置。 */
export interface CacheLayout {
  root: string
  /** GSV 源码和模型。 */
  gsvSource: string
  /** GSV 的 conda 环境，三份环境的底子。 */
  python: string
  /** RVC 模型目录（hubert_base.pt、rmvpe.pt、pretrained_v2/）。 */
  rvcModels: string
  /** RVC 专属 pip 包（轮子和源码包）。 */
  rvcPackages: string
  /** 打完整镜像用的 pip 轮子。 */
  wheels: string
  /** 打完整镜像的构建上下文（生成物）。 */
  context: string
  /** 打完整镜像要用的工具（micromamba）。 */
  tools: string
  /** 开发时挂进计算容器的暂存目录（生成物）。要和 python 在同一块盘上，环境用硬链接做。 */
  stage: string
}

export function cacheLayout(root = join(repoRoot(), '.cache')): CacheLayout {
  return {
    root,
    gsvSource: join(root, 'gsv', 'source'),
    python: join(root, 'gsv', 'python'),
    rvcModels: join(root, 'rvc', 'models'),
    rvcPackages: join(root, 'rvc', 'pip'),
    wheels: join(root, 'build', 'wheels'),
    context: join(root, 'build', 'context'),
    tools: join(root, 'build', 'tools'),
    stage: join(root, 'stage'),
  }
}
