// 计算容器镜像的组装。
//
// 镜像里是接收计算任务的程序（compute-agent 打成一个文件）和环境清单；环境放在容器里固定的位置 /opt/cyrano/envs/<名字>。
// 环境定义是数据，由用到它的插件交来：GSV 环境来自 GSV 适配插件，清洗环境来自数据集插件，RVC 环境来自 RVC 适配插件。
// 三份环境共用一份基础环境（/opt/cyrano/envs/base），每份环境的 Python 是看得到它的虚拟环境（见 build.ts 的 planBase）。
// 本机开发时用本机已有的环境做成同样结构的目录，只读挂进容器（见 stage.ts）。
// 环境清单里还写着启动时要复制的数据目录（如 GSV 的 NLTK 数据），开发用镜像和正式镜像都由接收计算任务的程序在启动时复制。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import type { EnvironmentSpec, ModelSpec } from '@cyrano/compute-agent'
import { pluginAsset } from '@cyrano/server-util'
import type { ModelLock } from './build'

export { cacheLayout, repoRoot, type CacheLayout } from './local'
export { composeImage } from './compose'

/** 容器里放环境的位置。 */
export const CONTAINER_ENVS = '/opt/cyrano/envs'

/** 容器里基础环境的前缀：三份环境都有、版本一致的包只装在这里一份。 */
export const CONTAINER_BASE = `${CONTAINER_ENVS}/base/python`

export interface EnvironmentDefinition {
  name: string
  title: string
  description: string
  source?: { repo: string; commit: string; exclude: string[] }
  python: { version: string; exclude: string[] }
  /**
   * 构建镜像用：锁定文件（相对插件目录）、要从源码编译的包、PyTorch 的软件源（官方地址）。
   * buildRequires 是源码包编译时要先装好的构建依赖（构建时不联网取）：只写包名的用锁定文件里的版本，写了版本的是锁定文件里没有的，装完就卸掉。
   */
  build: {
    conda: string
    pip: string
    /** 引擎专属的锁定文件，版本覆盖 pip 里的同名包。 */
    pipExtra?: string[]
    noBinary: string[]
    buildRequires: string[]
    /** 编译时不许看到 torch 的源码包（单独一批装，用假 torch 盖住）。 */
    withoutTorch?: string[]
    /** 只在构建时用的 conda 包（编译器等）：和编译在同一层里装、用、删，不留在镜像里。 */
    condaTools?: string[]
    torchIndex: string
  }
  /**
   * 模型：path 是镜像里的位置（相对环境的根目录，into 为 python 时相对 Python 环境的前缀）；
   * local 是本机来源（相对 modelsFrom 指的目录：source 是 GSV 源码目录，python 是已有的 Python 环境）。
   * 具体有哪些文件、多大、校验值是多少，在同一目录的 models.lock.json 里。
   * into 为 python 的是随镜像走的小数据；其余的不进镜像，第一次用到时下到缓存卷（file 为真表示这个路径是单个文件）。
   */
  models: Array<{
    name: string
    path: string
    local: string
    into?: 'root' | 'python'
    file?: boolean
    modelsFrom?: 'source' | 'python' | 'rvcModels'
  }>
  pythonPath: string[]
  vars: Record<string, string>
  /**
   * 计算容器启动时复制到容器里固定位置的数据目录：from 里 {python} 是 Python 环境的前缀，{root} 是环境的根目录。
   * 给只信任自己或 root 的文件的库用（GSV 的英文注音用的 NLTK），见 compute-agent 的 EnvironmentSpec.copies。
   */
  copies?: Array<{ from: string; to: string }>
  requires: string[]
  check: { modules: string[]; forbiddenPaths: string[]; forbiddenFiles: string[]; forbiddenModules: string[] }
}

/** 各插件交来的环境定义：清洗、GSV 和 RVC 环境。 */
export function loadDefinitions(): EnvironmentDefinition[] {
  return [
    ['gsv', 'environment.json'],
    ['dataset', 'environment.json'],
    ['rvc', 'environment.json'],
  ].map(([plugin, file]) => JSON.parse(readFileSync(pluginAsset(plugin!, file!), 'utf8')) as EnvironmentDefinition)
}

/**
 * 镜像里的环境清单，给接收计算任务的程序读。路径都是容器里的。
 * withLibraries 是自己那层留有 conda 包的环境（如 GSV 的 ffmpeg）：给它们的进程加上库路径，
 * 先找自己那层的库，再找基础环境的库（这些程序的库路径只指向自己那层）。
 * locks 是各环境的模型清单（环境名 -> 模型名 -> 清单），按需下载的模型连同来源写进环境清单，由计算容器下载。
 */
export function containerManifest(
  definitions: EnvironmentDefinition[],
  withLibraries: string[] = [],
  locks: Record<string, Record<string, ModelLock>> = {},
): { environments: Record<string, EnvironmentSpec> } {
  const environments: Record<string, EnvironmentSpec> = {}
  for (const definition of definitions) {
    const root = `${CONTAINER_ENVS}/${definition.name}/root`
    const prefix = `${CONTAINER_ENVS}/${definition.name}/python`
    const fill = (value: string) => value.replaceAll('{root}', root).replaceAll('{python}', prefix)
    const libraries: Record<string, string> = withLibraries.includes(definition.name) ? { LD_LIBRARY_PATH: `${prefix}/lib:${CONTAINER_BASE}/lib` } : {}
    environments[definition.name] = {
      python: `${prefix}/bin/python`,
      root,
      requires: definition.requires,
      pythonPath: definition.pythonPath,
      vars: { ...libraries, ...Object.fromEntries(Object.entries(definition.vars).map(([key, value]) => [key, fill(value)])) },
      ...(definition.copies ? { copies: definition.copies.map(({ from, to }) => ({ from: fill(from), to })) } : {}),
      ...downloadable(definition, locks[definition.name] ?? {}),
    }
  }
  return { environments }
}

/** 随镜像走的小数据（装进 Python 环境目录的）；其余模型按需下载。 */
export const isBundled = (model: EnvironmentDefinition['models'][number]) => model.into === 'python'

// 按需下载的模型：位置来自环境定义，文件和来源来自清单；清单里没有来源的不下。
function downloadable(definition: EnvironmentDefinition, locks: Record<string, ModelLock>): { models?: Record<string, ModelSpec> } {
  const models: Record<string, ModelSpec> = {}
  for (const model of definition.models.filter((item) => !isBundled(item))) {
    const lock = locks[model.name]
    if (!lock?.sources?.length) continue
    models[model.name] = {
      title: lock.title ?? model.name,
      path: model.path,
      ...(model.file ? { file: true } : {}),
      sources: lock.sources,
      ...(lock.groups ? { groups: lock.groups } : {}),
      files: lock.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    }
  }
  return Object.keys(models).length ? { models } : {}
}

export interface Mount {
  host: string
  container: string
}

export interface RunOptions {
  image: string
  name: string
  /** 本机端口，只在 127.0.0.1 上开。 */
  port: number
  /** 只读挂进去的环境和模型。 */
  mounts: Mount[]
  /** 显卡设备和驱动库的参数。 */
  gpu: string[]
  /** 额外的环境变量。 */
  env?: Record<string, string>
}

/**
 * 计算容器的共享内存大小。
 * docker 默认只给 64MB，训练的数据加载按批传张量，批一大就申请不到，训练进程卡住不退出。
 */
export const SHM_SIZE = '2g'

/**
 * 单独起计算容器的 docker 参数。挂进去的只有环境和模型（只读）和模型缓存卷；
 * 用户数据不挂，临时工作目录在容器自己里面，容器停了就没了。
 */
export function dockerRunArgs(options: RunOptions): string[] {
  const args = ['run', '-d', '--rm', '--name', options.name, '-p', `127.0.0.1:${options.port}:3300`]
  args.push('--shm-size', SHM_SIZE)
  args.push('-v', 'cyrano-compute-cache:/var/cyrano/cache')
  for (const mount of options.mounts) args.push('-v', `${mount.host}:${mount.container}:ro`)
  for (const [key, value] of Object.entries(options.env ?? {})) args.push('-e', `${key}=${value}`)
  args.push(...options.gpu, options.image)
  return args
}

/** 找显卡设备和驱动库时用到的文件系统，测试换成假的。 */
export interface GpuFs {
  exists(path: string): boolean
  list(dir: string): string[]
}

const realGpuFs: GpuFs = { exists: existsSync, list: (dir) => (existsSync(dir) ? readdirSync(dir) : []) }

export interface GpuSetup {
  /** 要挂进容器的设备文件。 */
  devices: string[]
  /** 要只读挂进容器的驱动程序和库。 */
  mounts: Mount[]
}

/**
 * 不装 NVIDIA 容器工具包也能用显卡：把设备和宿主驱动的几个库直接挂进去。
 * 驱动库只挑带完整版本号的真文件，挂成容器里的 .so.1。没有显卡时两项都是空，容器照样能起，只是 gpu 为假。
 */
export function gpuSetup(fs: GpuFs = realGpuFs): GpuSetup {
  const setup: GpuSetup = { devices: [], mounts: [] }
  // WSL2 不建 /dev/nvidiactl，显卡以 /dev/dxg 暴露，驱动库整个在 /usr/lib/wsl/lib。
  // 只认 /dev/nvidiactl 会让 WSL2 起出没有显卡的容器，计算端悄悄退回 CPU。
  if (!fs.exists('/dev/nvidiactl')) {
    if (!fs.exists('/dev/dxg')) return setup
    setup.devices.push('/dev/dxg')
    setup.mounts.push({ host: '/usr/lib/wsl/lib', container: '/usr/lib/wsl/lib' })
    return setup
  }
  for (const device of ['/dev/nvidiactl', '/dev/nvidia0', '/dev/nvidia-uvm', '/dev/nvidia-uvm-tools']) {
    if (fs.exists(device)) setup.devices.push(device)
  }
  if (fs.exists('/usr/bin/nvidia-smi')) setup.mounts.push({ host: '/usr/bin/nvidia-smi', container: '/usr/bin/nvidia-smi' })
  // 宿主驱动库的目录因发行版而异：Ubuntu 在 x86_64-linux-gnu，Fedora 在 lib64，Arch 直接在 /usr/lib。
  // 取第一个有带完整版本号的 libcuda 或 libnvidia-ml 的目录；容器里一律挂到 Ubuntu 的路径。
  const isReal = (file: string, name: string) => file.startsWith(`${name}.`) && /\.\d+\.\d+\.\d+$/.test(file)
  const target = '/usr/lib/x86_64-linux-gnu'
  for (const lib of [target, '/usr/lib64', '/usr/lib']) {
    const files = fs.list(lib)
    if (!files.some((file) => isReal(file, 'libcuda.so') || isReal(file, 'libnvidia-ml.so'))) continue
    for (const name of ['libcuda.so', 'libnvidia-ml.so', 'libnvidia-ptxjitcompiler.so', 'libnvidia-nvvm.so', 'libnvidia-gpucomp.so']) {
      const real = files.find((file) => isReal(file, name))
      if (real) setup.mounts.push({ host: `${lib}/${real}`, container: `${target}/${name}.1` })
    }
    break
  }
  return setup
}

/** 单独 docker run 时用的显卡参数。 */
export function gpuArgs(fs?: GpuFs): string[] {
  const setup = gpuSetup(fs)
  return [
    ...setup.devices.flatMap((device) => ['--device', device]),
    ...setup.mounts.flatMap((mount) => ['-v', `${mount.host}:${mount.container}:ro`]),
  ]
}
