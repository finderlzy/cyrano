// 计算容器镜像的构建：从各插件交来的环境定义生成构建上下文。
//
// 环境定义是数据：各插件目录下的 environment.json、依赖锁定文件和 models.lock.json（模型的文件清单、大小、校验值和下载地址）。
// 模型不进镜像：第一次用到时由计算容器下到缓存卷（见 compute-agent 的 models.ts），清单写进环境清单里。
// 只有装在 Python 环境目录里的小数据（NLTK 数据、日语词典）随镜像走：从本机已有的目录复制，复制前按清单核对。
// pip 包从本地轮子目录取（构建时由一个只读的小服务提供），镜像里的 Python 环境因此和锁定文件一一对应，三份环境共用同一批轮子。
//
// 三份环境共用一份基础环境：三份都有、版本一致的包（PyTorch、CUDA 运行库等）只装一份，
// 每份环境是看得到基础环境的虚拟环境，只装自己独有的包。基础环境装什么由锁定文件算出来，环境定义里不写。
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginAsset } from '@cyrano/server-util'
import type { ModelSource } from '@cyrano/compute-agent'
import { CONTAINER_BASE, CONTAINER_ENVS, containerManifest, isBundled, type EnvironmentDefinition } from './index'

export interface ModelFile {
  path: string
  size: number
  sha256: string
  /** 上游下载地址（逐个文件下载的模型有）。 */
  url?: string
}

export interface ModelLock {
  /** 随镜像走的小数据才有：上游的下载地址，只作记录，构建不下载。 */
  download?: Array<{ url: string; size: number; sha256: string; kind?: string }>
  /** 按需下载的模型才有：显示用的名字、候选来源和按用途分的组，格式见 compute-agent 的 models.ts。 */
  title?: string
  sources?: ModelSource[]
  groups?: Record<string, string[]>
  files: ModelFile[]
}

export interface BuildInput {
  /** 交来这份环境定义的插件目录。 */
  dir: string
  definition: EnvironmentDefinition
  /** 模型清单，键是 definition.models[].name。 */
  locks: Record<string, ModelLock>
  /** 该环境源码在本机的位置；不给就按环境选用 roots.source 或插件内的 RVC 源码。 */
  sourceDir?: string
}

/** 本机已有的来源目录：GSV 源码、RVC 模型和可选 Python 环境。 */
export interface BuildRoots {
  source: string
  python?: string
  rvcModels?: string
}

/** 各插件交来的环境定义和它们的锁定文件、模型清单。 */
export function loadBuildInputs(): BuildInput[] {
  return [
    ['gsv', 'environment.json'],
    ['dataset', 'environment.json'],
    ['rvc', 'environment.json'],
  ].map(([plugin, file]) => {
    const path = pluginAsset(plugin!, file!)
    const definition = JSON.parse(readFileSync(path, 'utf8')) as EnvironmentDefinition
    const lockFile = join(dirname(path), 'models.lock.json')
    return {
      dir: dirname(path),
      definition,
      locks: JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, ModelLock>,
      ...(plugin === 'rvc' ? { sourceDir: pluginAsset('rvc', 'scripts/vendor/rvc-source') } : {}),
    }
  })
}

export interface VerifyReport {
  ok: boolean
  problems: string[]
  checked: number
  bytes: number
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** 按清单核对一个目录：文件在不在、大小对不对，deep 时再核对校验值。清单以外的文件不管。 */
export async function verifyModels(lock: ModelLock, dir: string, options: { deep?: boolean } = {}): Promise<VerifyReport> {
  const deep = options.deep ?? true
  const report: VerifyReport = { ok: true, problems: [], checked: 0, bytes: 0 }
  for (const file of lock.files) {
    const path = join(dir, file.path)
    if (!existsSync(path)) {
      report.problems.push(`${file.path}：不存在`)
      continue
    }
    const size = statSync(path).size
    if (size !== file.size) {
      report.problems.push(`${file.path}：大小不对，清单是 ${file.size}，本机是 ${size}`)
      continue
    }
    if (deep && (await sha256Of(path)) !== file.sha256) {
      report.problems.push(`${file.path}：校验值不对`)
      continue
    }
    report.checked++
    report.bytes += size
  }
  report.ok = report.problems.length === 0
  return report
}

// pip 的包名：大小写不分，- _ . 都算一样。
const normalizeName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '_')
const nameOf = (line: string) => line.split(/[=<>~! ;[]/)[0]!

/** 锁定文件里去掉要排除的包，也去掉注释和空行。 */
export function filterPipLock(text: string, exclude: string[]): string[] {
  const dropped = new Set(exclude.map(normalizeName))
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .filter((line) => !dropped.has(normalizeName(nameOf(line))))
}

/** 合并环境基础锁和引擎专属锁；额外锁里的版本覆盖基础锁。 */
export function pipLockLines(input: BuildInput): string[] {
  const paths = [input.definition.build.pip, ...(input.definition.build.pipExtra ?? [])]
  const entries = paths.flatMap((path) => filterPipLock(readFileSync(join(input.dir, path), 'utf8'), input.definition.python.exclude))
  const merged = new Map<string, string>()
  for (const entry of entries) merged.set(normalizeName(nameOf(entry)), entry)
  return [...merged.values()]
}

/** conda 显式锁定文件里的一个包：名字、版本、构建号从文件名拆出来。 */
export interface CondaPackage {
  name: string
  version: string
  build: string
  line: string
}

/** 读 conda 显式锁定文件（@EXPLICIT 格式），只取包的地址行。 */
export function parseCondaLock(text: string): CondaPackage[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//.test(line))
    .map((line) => {
      // 文件名是 <名字>-<版本>-<构建号>，名字里可以有横线，版本和构建号里没有。
      const parts = line.split('#')[0]!.split('/').pop()!.replace(/\.(conda|tar\.bz2)$/, '').split('-')
      const build = parts.pop()!
      const version = parts.pop()!
      return { name: parts.join('-'), version, build, line }
    })
}

/** 一份环境自己那层：基础环境以外的 conda 包和 pip 包，以及只在构建时用、装完就删的 conda 包名。 */
export interface EnvironmentLayer {
  conda: string[]
  pip: string[]
  tools: string[]
}

/** 基础环境和各环境自己那层装什么。 */
export interface BasePlan {
  conda: string[]
  pip: string[]
  layers: Record<string, EnvironmentLayer>
}

/** 这一层有没有留到运行时的 conda 包（如 GSV 的 ffmpeg）：有的话运行时要让它的库能找到基础环境的库。 */
export function hasOwnLibraries(layer: EnvironmentLayer | undefined): boolean {
  if (!layer) return false
  const tools = new Set(layer.tools)
  return parseCondaLock(layer.conda.join('\n')).some((item) => !tools.has(item.name))
}

/** 自己那层留有 conda 包的环境，环境清单要给它们加库路径。 */
export function withLibraries(plan: BasePlan): string[] {
  return Object.keys(plan.layers).filter((name) => hasOwnLibraries(plan.layers[name]))
}

/**
 * 三份环境都有的包取交集作为基础环境，其余留在各自那层。
 * 交集按包名取，版本（conda 还要构建号）必须一致，不一致就报错：基础环境只能有一份，让锁定文件先对齐。
 * conda 包和 pip 包分开算；排除的包和引擎专属锁定文件都先算进各环境的最终集合。
 */
export function planBase(inputs: BuildInput[]): BasePlan {
  const names = inputs.map((input) => input.definition.name)
  if (names.includes('base')) throw new Error('环境不能叫 base，这个名字留给基础环境')
  const versions = new Set(inputs.map((input) => input.definition.python.version))
  if (versions.size > 1) throw new Error(`三份环境的 Python 版本不一样（${[...versions].join('、')}），没法共用基础环境`)

  const conda = inputs.map((input) => new Map(parseCondaLock(readFileSync(join(input.dir, input.definition.build.conda), 'utf8')).map((item) => [item.name, item])))
  const pip = inputs.map((input) => new Map(pipLockLines(input).map((line) => [normalizeName(nameOf(line)), line])))
  const problems: string[] = []
  const shared = <T>(maps: Array<Map<string, T>>, key: (item: T) => string, what: string): Set<string> => {
    const result = new Set<string>()
    for (const name of maps[0]!.keys()) {
      if (!maps.every((map) => map.has(name))) continue
      const keys = maps.map((map) => key(map.get(name)!))
      if (new Set(keys).size === 1) result.add(name)
      else problems.push(`${what} ${name}：${keys.map((value, index) => `${names[index]} 是 ${value}`).join('，')}`)
    }
    return result
  }
  const baseConda = shared(conda, (item) => `${item.version}-${item.build}`, 'conda 包')
  const basePip = shared(pip, (line) => line.split('==')[1] ?? line, 'pip 包')
  if (problems.length) throw new Error(`三份环境都有、版本却不一致的包，先对齐锁定文件：\n${problems.join('\n')}`)
  if (!baseConda.has('python')) throw new Error('三份环境的 conda 锁定文件里没有同一个 python，没法共用基础环境')

  const layers: Record<string, EnvironmentLayer> = {}
  inputs.forEach((input, index) => {
    const { definition } = input
    const ownConda = [...conda[index]!.values()].filter((item) => !baseConda.has(item.name))
    const tools = definition.build.condaTools ?? []
    const missing = tools.filter((tool) => !ownConda.some((item) => item.name === tool))
    if (missing.length) throw new Error(`${definition.name} 的构建工具不在它自己那层的 conda 包里：${missing.join('、')}`)
    // 基础环境不编译：要从源码编译的包只能在各环境自己那层。
    const compiled = definition.build.noBinary.filter((name) => basePip.has(normalizeName(name)))
    if (compiled.length) throw new Error(`${definition.name} 要从源码编译的包落在了基础环境里：${compiled.join('、')}`)
    layers[definition.name] = {
      conda: ownConda.map((item) => item.line),
      pip: [...pip[index]!.entries()].filter(([name]) => !basePip.has(name)).map(([, line]) => line),
      tools,
    }
  })
  return {
    conda: [...conda[0]!.values()].filter((item) => baseConda.has(item.name)).map((item) => item.line),
    pip: [...pip[0]!.entries()].filter(([name]) => basePip.has(name)).map(([, line]) => line),
    layers,
  }
}

/** 基础环境的 pip 包每层大约装多少字节的轮子：推送和拉取一层要一口气传完，断了整层重来，层不能太大。 */
export const PIP_LAYER_BYTES = 1_000_000_000

/**
 * 把 pip 包按轮子大小分成几组，每组一层，每组不超过 budget（单个包比 budget 大就自成一组）。
 * 大的先放，放进第一个装得下的组；组里按锁定文件原来的顺序。不知道大小的包算 0。
 */
export function splitPipLayers(lines: string[], sizeOf: (line: string) => number, budget = PIP_LAYER_BYTES): string[][] {
  const groups: Array<{ bytes: number; lines: string[] }> = []
  const order = new Map(lines.map((line, index) => [line, index]))
  for (const line of [...lines].sort((a, b) => sizeOf(b) - sizeOf(a) || order.get(a)! - order.get(b)!)) {
    const size = sizeOf(line)
    const group = groups.find((item) => item.bytes + size <= budget)
    if (group) {
      group.bytes += size
      group.lines.push(line)
    } else groups.push({ bytes: size, lines: [line] })
  }
  return groups.map((group) => group.lines.sort((a, b) => order.get(a)! - order.get(b)!))
}

// 轮子（或源码包）的文件名认成"规范化的包名==版本"；锁定文件的一行也认成同样的键。
function wheelKey(file: string): string | undefined {
  const match = /^(.+?)-(\d[^-]*?)(?:-|\.tar\.gz$|\.zip$)/.exec(file)
  return match ? `${normalizeName(match[1]!)}==${decodeURIComponent(match[2]!)}` : undefined
}
const lockKey = (line: string) => `${normalizeName(nameOf(line))}==${line.split('==')[1]}`

/** 轮子目录里每个包的文件大小。 */
export function wheelSizes(dir: string): Map<string, number> {
  const sizes = new Map<string, number>()
  for (const file of readdirSync(dir)) {
    const key = wheelKey(file)
    if (key) sizes.set(key, statSync(join(dir, file)).size)
  }
  return sizes
}

/** 锁定文件里没有对应轮子（或源码包）的包。文件名里的版本号和包名按 pip 的规则比。 */
export function checkWheels(lock: string[], files: string[]): string[] {
  const have = new Set(files.flatMap((file) => wheelKey(file) ?? []))
  return lock.filter((line) => !have.has(lockKey(line)))
}

/** 构建时核对环境自己那层没有盖住基础环境的脚本（也是计算容器检查时用的那份）。 */
const LAYER_CHECK = fileURLToPath(new URL('../scripts/layer_check.py', import.meta.url))

// 一份环境的每个模型在镜像里的位置和在构建上下文里的位置。
const modelTarget = (env: EnvironmentDefinition, model: EnvironmentDefinition['models'][number]) =>
  `${CONTAINER_ENVS}/${env.name}/${model.into === 'python' ? 'python' : 'root'}/${model.path}`
const modelContext = (env: EnvironmentDefinition, model: EnvironmentDefinition['models'][number]) => `models/${env.name}/${model.name}`

/** 构建依赖里锁定文件没有的那几个包名（写了版本的）。 */
export function extraBuildRequires(env: EnvironmentDefinition): string[] {
  return env.build.buildRequires.filter((entry) => entry.includes('==')).map((entry) => entry.split('==')[0]!)
}

/** 构建依赖展开成 pip 的需求行：只写包名的取锁定文件里的版本，写了版本的原样。 */
export function buildRequiresLines(env: EnvironmentDefinition, lock: string[]): string[] {
  const byName = new Map(lock.map((line) => [normalizeName(nameOf(line)), line]))
  return env.build.buildRequires.map((entry) => {
    if (entry.includes('==')) return entry
    const line = byName.get(normalizeName(entry))
    if (!line) throw new Error(`${env.name} 的构建依赖 ${entry} 不在锁定文件里，要写上版本`)
    return line
  })
}

// 基础环境里已有的包，构建依赖里就不再列：装进环境自己那层会盖住基础环境的那份。
const notInBase = (plan: BasePlan) => {
  const base = new Set(plan.pip.map((line) => normalizeName(nameOf(line))))
  return (entry: string) => !base.has(normalizeName(nameOf(entry)))
}

/** 环境自己那层要先装好的构建依赖（基础环境里已有的不算）。 */
export function ownBuildRequires(env: EnvironmentDefinition, lock: string[], plan: BasePlan): string[] {
  return buildRequiresLines(env, lock).filter(notInBase(plan))
}

/**
 * 计算容器镜像的 Dockerfile，按变动从少到多分层：
 * 基础环境（conda 一层，pip 按轮子大小分几层），三份环境各一层，然后源码、随镜像走的小数据，最后是接收计算任务的程序和环境清单。
 * 模型不在镜像里。
 */
export function renderDockerfile(definitions: EnvironmentDefinition[], plan: BasePlan, pipLayers = 1): string {
  const lines: string[] = [
    '# 计算容器的镜像，由 pnpm compute:image 生成构建上下文后构建，不要手改。',
    '# 一条线做到底，不用多阶段复制，免得构建时磁盘里同时放着阶段镜像和最终镜像。',
    '# 三份环境共用一份基础环境（三份都有、版本一致的包，含 PyTorch 和 CUDA 运行库），每份环境是看得到它的虚拟环境，只装自己独有的包。',
    '# 每层先用 micromamba 按锁定文件装 conda 包，再从本地轮子目录按锁定文件装 pip 包（不联网找新版本）。',
    '# 编译器只在构建时用：装、编译、删在同一层里做完，不留在镜像里。',
    '# 源码和装进 Python 环境的小数据从构建上下文复制，镜像里不下载，也没有模型（模型第一次用到时下到缓存卷）。',
    '# 只有 CUDA 12.8 这一种 PyTorch，它自带运行库，不装 CUDA 开发工具。',
    '',
    'FROM node:24-slim AS node',
    '',
    'FROM ubuntu:24.04',
    // 容器里排错常用 curl 试网络。基础镜像里没有，装一次随镜像留着；换软件源用 --apt（地址要用 http）。
    'ARG APT_MIRROR=',
    'RUN if [ -n "$APT_MIRROR" ]; then sed -i "s#http://archive.ubuntu.com#${APT_MIRROR}#g; s#http://security.ubuntu.com#${APT_MIRROR}#g" /etc/apt/sources.list.d/ubuntu.sources; fi',
    'RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*',
    'COPY micromamba /usr/local/bin/micromamba',
    'RUN chmod +x /usr/local/bin/micromamba',
    // 基础镜像里没有根证书，micromamba 走 https 取包要用；用构建机上的那份。
    'COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt',
    'COPY layer_check.py /tmp/layer_check.py',
    'ENV MAMBA_ROOT_PREFIX=/opt/mamba \\',
    '    PIP_NO_CACHE_DIR=1 \\',
    '    PIP_DISABLE_PIP_VERSION_CHECK=1',
    'ARG CONDA_MIRROR=',
    'ARG WHEELS_URL',
    '',
  ]
  const mirror = (file: string) => `if [ -n "$CONDA_MIRROR" ]; then sed -i "s#https://conda.anaconda.org/conda-forge#${'$'}{CONDA_MIRROR}#g" ${file}; fi`
  const install = '-m pip install --no-index --find-links "$WHEELS_URL" --trusted-host host.docker.internal --no-deps'
  const run = (steps: string[]) => `RUN ${steps.join(' \\\n && ')}`

  lines.push(
    '# 基础环境',
    'COPY envs/base/ /tmp/base/',
    run([mirror('/tmp/base/conda.lock'), `micromamba create -y -p ${CONTAINER_BASE} --file /tmp/base/conda.lock`, 'micromamba clean -a -y']),
    // pip 包分几层装，每层约 1GB：一层要一口气推送、拉取完，断了整层重来。
    ...(plan.pip.length
      ? Array.from({ length: pipLayers }, (_, index) => `RUN ${CONTAINER_BASE}/bin/python ${install} --no-build-isolation -r /tmp/base/pip.${index + 1}.lock`)
      : []),
    'RUN rm -rf /tmp/base',
    '',
  )

  for (const env of definitions) {
    const layer = plan.layers[env.name]!
    const prefix = `${CONTAINER_ENVS}/${env.name}/python`
    const tmp = `/tmp/${env.name}`
    // 环境自己那层的 bin 排在最前：编译时用它里面的编译器，python 是指向基础环境的虚拟环境。
    // 这层工具依赖的包可能被分进了基础环境（Python 也依赖它们），编译时要让工具看得到：
    // 有 conda 包就加上和运行时一样的库路径（cmake 要的 libexpat）；
    // 有编译器就让它到基础环境找链接器（ld 在 ld_impl_linux-64 里）。
    const libraries = layer.conda.length ? `LD_LIBRARY_PATH=${prefix}/lib:${CONTAINER_BASE}/lib ` : ''
    const linker = layer.tools.length ? `COMPILER_PATH=${CONTAINER_BASE}/x86_64-conda-linux-gnu/bin ` : ''
    const pip = `${libraries}${linker}PATH=${prefix}/bin:$PATH python ${install}`
    const noBinary = env.build.noBinary.length ? ` --no-binary ${env.build.noBinary.join(',')}` : ''
    const extras = extraBuildRequires(env)
    const steps: string[] = []
    if (layer.conda.length) steps.push(mirror(`${tmp}/conda.lock`), `micromamba create -y -p ${prefix} --file ${tmp}/conda.lock`, 'micromamba clean -a -y')
    steps.push(`${CONTAINER_BASE}/bin/python -m venv --system-site-packages --without-pip ${prefix}`)
    if (env.build.buildRequires.some(notInBase(plan))) steps.push(`${pip} -r ${tmp}/pip.first`)
    // 编译时不许看到 torch 的源码包先单独装：PYTHONPATH 最前面放一个一导入就报错的假 torch。
    if (env.build.withoutTorch?.length) {
      steps.push(
        `mkdir -p /tmp/notorch/torch && echo 'raise ImportError("torch is hidden while building this package")' > /tmp/notorch/torch/__init__.py`,
        `PYTHONPATH=/tmp/notorch ${pip} --no-build-isolation${noBinary} -r ${tmp}/pip.notorch`,
      )
    }
    if (layer.pip.length) steps.push(`${pip} --no-build-isolation${noBinary} -r ${tmp}/pip.lock`)
    // 构建依赖里锁定文件没有的、只在构建时用的 conda 包（编译器等），在同一层里删掉，不占镜像。
    if (extras.length) steps.push(`PATH=${prefix}/bin:$PATH python -m pip uninstall -y ${extras.join(' ')}`)
    if (layer.tools.length) steps.push(`micromamba remove -y --force -p ${prefix} ${layer.tools.join(' ')}`, 'micromamba clean -a -y')
    // 环境自己那层不许有基础环境里也有的包。
    steps.push(`${prefix}/bin/python /tmp/layer_check.py`, `rm -rf ${tmp} /tmp/notorch`)
    lines.push(`# ${env.title}`, `COPY envs/${env.name}/ ${tmp}/`, run(steps), '')
  }

  lines.push('RUN rm -rf /tmp/* /usr/local/bin/micromamba /opt/mamba', 'COPY --from=node /usr/local/bin/node /usr/local/bin/node', '')
  for (const env of definitions) if (env.source) lines.push(`COPY src/${env.name} ${CONTAINER_ENVS}/${env.name}/root`)
  for (const env of definitions) for (const model of env.models.filter(isBundled)) lines.push(`COPY ${modelContext(env, model)} ${modelTarget(env, model)}`)
  lines.push(
    '',
    'RUN mkdir -p /var/cyrano/work /var/cyrano/cache',
    'COPY agent.mjs environments.json /opt/cyrano/',
    'ENV CYRANO_COMPUTE_ENVIRONMENTS=/opt/cyrano/environments.json \\',
    '    CYRANO_COMPUTE_WORK=/var/cyrano/work \\',
    '    CYRANO_COMPUTE_CACHE=/var/cyrano/cache \\',
    '    CYRANO_COMPUTE_PORT=3300 \\',
    '    NVIDIA_DRIVER_CAPABILITIES=compute,utility \\',
    '    LANG=C.UTF-8',
    'EXPOSE 3300',
    'CMD ["node", "/opt/cyrano/agent.mjs"]',
  )
  return `${lines.join('\n')}\n`
}

export interface BuildContextOptions {
  inputs: BuildInput[]
  roots: BuildRoots
  out: string
  /** 打包好的接收计算任务的程序。 */
  agentFile: string
  /** micromamba 可执行文件。 */
  micromamba: string
  /** 根证书文件，给 micromamba 取包用；不给就用本机系统的那份。 */
  caBundle?: string
  /** 轮子目录：基础环境的 pip 包按这里的轮子大小分层；不给就只分一层。 */
  wheels?: string
  /** 核对随镜像走的小数据的校验值；默认核对。 */
  deep?: boolean
  log?: (message: string) => void
}

// 同一块磁盘上用硬链接，不占双份空间；不在同一块磁盘就复制。
function linkOrCopy(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true })
  rmSync(to, { force: true })
  try {
    linkSync(from, to)
  } catch {
    copyFileSync(from, to)
  }
}

function localRoot(input: BuildInput, model: EnvironmentDefinition['models'][number], roots: BuildRoots): string {
  const base = model.modelsFrom === 'python' ? roots.python : model.modelsFrom === 'rvcModels' ? roots.rvcModels : roots.source
  if (!base) throw new Error(`${input.definition.name}/${model.name} 的模型来自 ${model.modelsFrom ?? 'source'}，但没有指定对应的目录`)
  return join(base, model.local)
}

/**
 * 生成构建上下文：Dockerfile、接收计算任务的程序、环境清单、各环境的锁定文件、源码、随镜像走的小数据。
 * 先核对这些小数据和模型清单，有任何一项不对就只返回问题，不生成。
 */
export async function makeBuildContext(options: BuildContextOptions): Promise<{ problems: string[]; out: string }> {
  const log = options.log ?? (() => undefined)
  const problems: string[] = []
  for (const input of options.inputs) {
    for (const model of input.definition.models) {
      if (!isBundled(model)) {
        // 按需下载的模型不进镜像，只核对它的清单：每个文件有大小、校验值，也有能下的来源。
        const lock = input.locks[model.name]
        if (!lock?.files.length || !lock.sources?.length) problems.push(`${input.definition.name}/${model.name}：清单里没有文件或下载来源`)
        continue
      }
      const lock = input.locks[model.name]
      if (!lock) {
        problems.push(`${input.definition.name}/${model.name}：模型清单里没有它`)
        continue
      }
      log(`核对 ${input.definition.name}/${model.name}（${lock.files.length} 个文件）…`)
      const report = await verifyModels(lock, localRoot(input, model, options.roots), { deep: options.deep })
      for (const problem of report.problems) problems.push(`${input.definition.name}/${model.name}/${problem}`)
    }
  }
  if (problems.length) return { problems, out: options.out }

  rmSync(options.out, { recursive: true, force: true })
  mkdirSync(options.out, { recursive: true })
  const definitions = options.inputs.map((input) => input.definition)
  const plan = planBase(options.inputs)
  const sizes = options.wheels ? wheelSizes(options.wheels) : new Map<string, number>()
  const pipLayers = options.wheels
    ? splitPipLayers(plan.pip, (line) => sizes.get(lockKey(line)) ?? 0)
    : [plan.pip]
  writeFileSync(join(options.out, 'Dockerfile'), renderDockerfile(definitions, plan, pipLayers.length))
  const locks = Object.fromEntries(options.inputs.map((input) => [input.definition.name, input.locks]))
  writeFileSync(join(options.out, 'environments.json'), `${JSON.stringify(containerManifest(definitions, withLibraries(plan), locks), null, 2)}\n`)
  copyFileSync(options.agentFile, join(options.out, 'agent.mjs'))
  copyFileSync(options.micromamba, join(options.out, 'micromamba'))
  copyFileSync(LAYER_CHECK, join(options.out, 'layer_check.py'))
  const caBundle = options.caBundle ?? ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem'].find((path) => existsSync(path))
  if (!caBundle) throw new Error('找不到系统的根证书文件，用 caBundle 指定一个')
  copyFileSync(caBundle, join(options.out, 'ca-certificates.crt'))

  // 基础环境和各环境自己那层的锁定文件：都由三份环境的锁定文件算出来，空的不写。
  const lockFile = (path: string, lines: string[], conda = false) => {
    if (!lines.length) return
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${[...(conda ? ['# 由 compute:context 从各环境的锁定文件算出，不要手改。', '@EXPLICIT'] : []), ...lines].join('\n')}\n`)
  }
  lockFile(join(options.out, 'envs', 'base', 'conda.lock'), plan.conda, true)
  pipLayers.forEach((lines, index) => lockFile(join(options.out, 'envs', 'base', `pip.${index + 1}.lock`), lines))

  for (const input of options.inputs) {
    const { definition } = input
    const layer = plan.layers[definition.name]!
    const env = join(options.out, 'envs', definition.name)
    mkdirSync(env, { recursive: true })
    lockFile(join(env, 'conda.lock'), layer.conda, true)
    lockFile(join(env, 'pip.lock'), layer.pip)
    lockFile(join(env, 'pip.first'), ownBuildRequires(definition, pipLockLines(input), plan))
    if (definition.build.withoutTorch?.length) {
      const hidden = new Set(definition.build.withoutTorch.map(normalizeName))
      writeFileSync(join(env, 'pip.notorch'), `${layer.pip.filter((line) => hidden.has(normalizeName(nameOf(line)))).join('\n')}\n`)
    }

    if (definition.source) {
      // 模型的位置不从源码里带：本机上模型常和源码放在一起，镜像里它们走自己的清单（核对过、只放清单里的文件）。
      const excluded = new Set([...definition.source.exclude, ...definition.models.filter((model) => model.into !== 'python').map((model) => model.path)])
      const from = input.sourceDir ?? options.roots.source
      cpSync(from, join(options.out, 'src', definition.name), {
        recursive: true,
        filter: (path) => {
          const rel = relative(from, path)
          if (!rel) return true
          const parts = rel.split('/')
          if (parts.includes('__pycache__')) return false
          return !parts.some((_, index) => excluded.has(parts.slice(0, index + 1).join('/')))
        },
      })
    }
    for (const model of definition.models.filter(isBundled)) {
      const root = localRoot(input, model, options.roots)
      for (const file of input.locks[model.name]!.files) linkOrCopy(join(root, file.path), join(options.out, modelContext(definition, model), file.path))
    }
  }
  return { problems: [], out: options.out }
}
