// 本机开发用的计算容器目录：用本机已有的 GSV conda 环境做成和镜像里一样结构的目录，只读挂进计算容器。
//
// 基础环境是本机环境的硬链接副本，去掉基础环境以外的 conda 包和 pip 包；
// 每份环境是指向容器里基础环境的虚拟环境，自己独有的包从本机环境按文件清单硬链接过去；
// RVC 专属的包从本地包目录离线装进 RVC 自己那层。
// 哪些包算基础环境、哪些算各环境自己的，和打正式镜像一样由锁定文件算出（planBase），compute:check 两边核对的是同一个东西。
// 全程只新建、删除硬链接，不改动任何文件的内容，本机环境原样不动。
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { pluginAsset } from '@cyrano/server-util'
import { loadBuildInputs, parseCondaLock, planBase, type BasePlan } from './build'
import { CONTAINER_BASE, CONTAINER_ENVS, type EnvironmentDefinition, type Mount } from './index'

// pip 的包名：大小写不分，- _ . 都算一样。
const normalizeName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '_')
const nameOf = (line: string) => normalizeName(line.split(/[=<>~! ;[]/)[0]!)

export interface StageInput {
  /** 放做好的目录的地方。要和 python 在同一块磁盘上，环境用硬链接做，不占空间。 */
  stage: string
  /** 本机已有的 Python 环境（conda 环境的前缀），三份环境都从它来。 */
  python: string
  /** 本机已有的 GSV 源码。 */
  gsv: string
  /** GSV 的底模目录（GPT_SoVITS/pretrained_models）。 */
  pretrained: string
  /** 人声分离和去混响模型的目录。 */
  uvr5: string
  /** 识别模型的目录。 */
  asr: string
  /** RVC 的模型目录（hubert_base.pt、rmvpe.pt、pretrained_v2/）；不给就不做 RVC 环境。 */
  rvcModels?: string
  /** RVC 专属 pip 包（轮子和源码包）所在的目录，做 RVC 环境时必给。 */
  rvcPackages?: string
  /** 测试用：基础环境和各环境自己那层装什么；不给就按真实的锁定文件算。 */
  plan?: BasePlan
  /** 测试用：两个路径能不能建硬链接。 */
  linkCheck?: (a: string, b: string) => boolean
  /** 测试用：往 Python 环境里离线装包，steps 按顺序装（先装编译要用的）。 */
  install?: (prefix: string, steps: InstallStep[], packages: string, noBinary: string[]) => void
}

/** 一批要装的包；hideTorch 表示编译时让它看不到 torch（见环境定义的 build.withoutTorch）。 */
export interface InstallStep {
  lines: string[]
  hideTorch?: boolean
}

export interface StageResult {
  mounts: Mount[]
  /** 基础环境里去掉的本机包（基础环境以外的）。 */
  removed: string[]
  /** 锁定文件里有、本机环境里没有的包，各环境自己那层因此缺了它们。 */
  missing: string[]
}

// ---- 本机环境里有什么 ----

/** 本机 conda 环境里的一个 conda 包：conda-meta 里的名字、依赖和它装的文件（相对前缀）。 */
export interface LocalConda {
  name: string
  meta: string
  depends: string[]
  files: string[]
}

export function readCondaMeta(prefix: string): LocalConda[] {
  const dir = join(prefix, 'conda-meta')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => {
      const data = JSON.parse(readFileSync(join(dir, entry), 'utf8')) as { name?: string; depends?: string[]; files?: string[] }
      return {
        name: data.name ?? entry.slice(0, -'.json'.length).split('-').slice(0, -2).join('-'),
        meta: entry,
        depends: (data.depends ?? []).map((spec) => spec.split(' ')[0]!),
        files: data.files ?? [],
      }
    })
}

/** 本机环境里的一个 pip 包：dist-info 目录和 RECORD 里列的文件（都相对前缀，前缀以外的不算）。 */
export interface LocalDist {
  name: string
  info: string
  files: string[]
}

export function readDists(prefix: string): LocalDist[] {
  const lib = join(prefix, 'lib')
  if (!existsSync(lib)) return []
  const dists: LocalDist[] = []
  // 只看真目录：conda 的 Python 还带一个指向 python3.10 的 python3.1 链接，跟进去会把每个包读两遍，
  // 多出来的那份路径既对不上 conda 包的文件清单，链接到虚拟环境里也落在 Python 不找的目录。
  const pythons = readdirSync(lib, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith('python'))
  for (const { name: python } of pythons) {
    const site = join(lib, python, 'site-packages')
    if (!existsSync(site)) continue
    for (const entry of readdirSync(site).filter((item) => item.endsWith('.dist-info'))) {
      const record = join(site, entry, 'RECORD')
      const files = existsSync(record)
        ? readFileSync(record, 'utf8')
            .split('\n')
            .map((line) => line.split(',')[0]?.trim())
            .filter((path): path is string => !!path)
            .map((path) => relative(prefix, normalize(join(site, path))))
            .filter((path) => !path.startsWith('..'))
        : []
      dists.push({ name: normalizeName(entry.split('-')[0]!), info: relative(prefix, join(site, entry)), files })
    }
  }
  return dists
}

/** 从 roots 出发沿依赖找本机有的 conda 包（虚拟包如 __glibc 不算）。 */
export function condaClosure(packages: LocalConda[], roots: string[]): Set<string> {
  const byName = new Map(packages.map((item) => [item.name, item]))
  const found = new Set<string>()
  const todo = roots.filter((name) => byName.has(name))
  while (todo.length) {
    const name = todo.pop()!
    if (found.has(name)) continue
    found.add(name)
    for (const dep of byName.get(name)!.depends) if (byName.has(dep) && !found.has(dep)) todo.push(dep)
  }
  return found
}

/**
 * 本机 conda 包怎么分。本机环境和锁定文件的包名不全一样（本机可能混着别的软件源），所以按依赖找：
 * 基础环境是锁定文件里基础环境的包（至少有 python）在本机的依赖闭包；
 * 各环境自己那层是锁定文件里它独有的包（构建工具除外）在本机的依赖闭包，去掉基础环境已有的。
 * 两边都够不着的（如本机另装的工具）哪里都不放。
 */
export function splitLocalConda(packages: LocalConda[], plan: BasePlan): { base: Set<string>; layers: Record<string, Set<string>> } {
  const names = (lines: string[]) => parseCondaLock(lines.join('\n')).map((item) => item.name)
  const base = condaClosure(packages, [...names(plan.conda), 'python'])
  const layers: Record<string, Set<string>> = {}
  for (const [env, layer] of Object.entries(plan.layers)) {
    const tools = new Set(layer.tools)
    const own = condaClosure(packages, names(layer.conda).filter((name) => !tools.has(name)))
    layers[env] = new Set([...own].filter((name) => !base.has(name)))
  }
  return { base, layers }
}

// ---- 文件操作：只建、删硬链接和符号链接 ----

/** 把 from 前缀下的这些文件（相对路径）链接到 to 前缀下同样的位置：普通文件用硬链接，符号链接照原样建。 */
function linkFiles(from: string, to: string, files: string[]): void {
  for (const file of files) {
    const source = join(from, file)
    let stat
    try {
      stat = lstatSync(source)
    } catch {
      continue
    }
    if (stat.isDirectory()) continue
    const target = join(to, file)
    mkdirSync(dirname(target), { recursive: true })
    rmSync(target, { force: true })
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target)
    else linkSync(source, target)
  }
}

/** 整个目录树链接过去。 */
function linkTree(from: string, to: string): void {
  const walk = (dir: string): string[] =>
    readdirSync(join(from, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    )
  mkdirSync(to, { recursive: true })
  linkFiles(from, to, walk(''))
}

/** 删掉前缀下的这些文件（相对路径），再从深到浅删掉因此空了的目录。 */
function removeFiles(prefix: string, files: Iterable<string>): void {
  const dirs = new Set<string>()
  for (const file of files) {
    const path = join(prefix, file)
    if (relative(prefix, path).startsWith('..')) continue
    rmSync(path, { recursive: true, force: true })
    dirs.add(dirname(path))
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) removeEmptyUp(dir, prefix)
}

function removeEmptyUp(dir: string, stop: string): void {
  let current = dir
  while (current.startsWith(`${stop}/`)) {
    try {
      rmSync(join(current, '__pycache__'), { recursive: true, force: true })
      if (readdirSync(current).length) return
      rmdirSync(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

/**
 * 去掉的包在 site-packages 下的包目录（留下的包不用的）。
 * 包运行时往自己目录里写的文件不在 RECORD 里，按 RECORD 删完还会剩下：
 * 比如 gradio 留下的 launches.json，剩下的目录会被当成命名空间包，照样导入得了。
 */
function packageDirs(dropped: LocalDist[], kept: string[]): string[] {
  const top = (file: string) => /^(lib\/python[^/]+\/site-packages\/[^/]+)\/./.exec(file)?.[1]
  const used = new Set(kept.flatMap((file) => top(file) ?? []))
  return [...new Set(dropped.flatMap((dist) => dist.files.flatMap((file) => top(file) ?? [])))].filter((dir) => !used.has(dir) && !dir.endsWith('.dist-info'))
}

/**
 * 从一个 Python 环境里去掉这些包：按 dist-info 里的 RECORD 删掉它装的文件，再删 dist-info，留下的空目录一并删掉。
 * 只删文件不改文件，所以对硬链接出来的环境也安全，原来的环境不受影响。返回删掉的包（dist-info 的名字）。
 */
export function removeDistributions(prefix: string, names: string[]): string[] {
  const wanted = new Set(names.map(normalizeName))
  const removed: string[] = []
  for (const dist of readDists(prefix).filter((item) => wanted.has(item.name))) {
    removeFiles(prefix, [...dist.files, dist.info])
    removed.push(dist.info.split('/').pop()!.slice(0, -'.dist-info'.length))
  }
  return removed
}

/**
 * 写一个虚拟环境的骨架：pyvenv.cfg 和指向基础环境解释器的 python。
 * home 是基础环境 bin 的位置；开发时写容器里的路径，在宿主上这些链接是断的，挂进容器才接上。
 */
export function writeVenv(prefix: string, home: string, version: string): void {
  mkdirSync(join(prefix, 'bin'), { recursive: true })
  mkdirSync(join(prefix, 'lib', `python${version}`, 'site-packages'), { recursive: true })
  writeFileSync(join(prefix, 'pyvenv.cfg'), `home = ${home}\ninclude-system-site-packages = true\nversion = ${version}\n`)
  for (const [name, target] of [['python', `${home}/python${version}`], ['python3', 'python'], [`python${version}`, 'python']]) {
    rmSync(join(prefix, 'bin', name!), { force: true })
    symlinkSync(target!, join(prefix, 'bin', name!))
  }
}

/** 环境自己那层和基础环境都有的包（pip 包按名字，conda 包加 conda: 前缀）；和 scripts/layer_check.py 查的一样。 */
export function shadowedPackages(base: string, env: string): string[] {
  const names = (prefix: string) =>
    new Set([...readDists(prefix).map((dist) => dist.name), ...readCondaMeta(prefix).map((item) => `conda:${item.name}`)])
  const inBase = names(base)
  return [...names(env)].filter((name) => inBase.has(name)).sort()
}

// ---- 装 RVC 专属包 ----

/** 从本地包目录离线装包，不带依赖、不另建编译环境（编译要用环境里已有的 numpy、Cython）。 */
function pipInstall(prefix: string, steps: InstallStep[], packages: string, noBinary: string[]): void {
  const shim = mkdtempSync(join(tmpdir(), 'cyrano-no-torch-'))
  try {
    writeTorchShim(shim)
    for (const step of steps.filter((item) => item.lines.length)) {
      execFileSync(join(prefix, 'bin', 'python'), [
        '-m', 'pip', 'install', '--no-index', '--find-links', packages, '--no-deps', '--no-build-isolation', '--no-cache-dir',
        ...(noBinary.length ? [`--no-binary=${noBinary.join(',')}`] : []),
        ...step.lines,
      ], { stdio: 'inherit', env: step.hideTorch ? { ...process.env, PYTHONPATH: shim } : process.env })
    }
  } finally {
    rmSync(shim, { recursive: true, force: true })
  }
}

/**
 * 一个导入就报错的假 torch，放在 PYTHONPATH 最前面，编译时盖住环境里真的 torch。
 * fairseq 0.12.2 的 setup.py 能导入 torch 就去编译它的 C++ 扩展，而源码包里缺了其中一个文件；RVC 用不到这些扩展。
 */
export function writeTorchShim(dir: string): void {
  mkdirSync(join(dir, 'torch'), { recursive: true })
  writeFileSync(join(dir, 'torch', '__init__.py'), 'raise ImportError("torch is hidden while building this package")\n')
}

/** pip 装的命令行脚本开头写的是装的时候的解释器（宿主路径），改成容器里的。只改 pip 新写的文件，硬链接来的不碰。 */
function retargetScripts(bin: string, from: string, to: string): void {
  for (const entry of readdirSync(bin)) {
    const path = join(bin, entry)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink > 1) continue
    const text = readFileSync(path)
    const head = `#!${from}`
    if (text.subarray(0, head.length).toString() !== head) continue
    writeFileSync(path, Buffer.concat([Buffer.from(`#!${to}`), text.subarray(head.length)]))
  }
}

const sameDevice = (a: string, b: string) => statSync(a).dev === statSync(b).dev
const lockLines = (text: string) => text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))

// ---- 做暂存目录 ----

/**
 * 用本机已有的环境做成挂进计算容器的目录，结构和正式镜像一样：
 * base/python 是基础环境，<环境>/python 是虚拟环境，<环境>/root 是源码和模型的挂载点。
 * GSV 源码复制一份，去掉清洗用的代码和用户自己的东西；模型只读挂进去。
 * 返回挂载表，也写进 stage/mounts.json。
 */
export function stageLocal(input: StageInput): StageResult {
  const inputs = loadBuildInputs()
  const definitions = inputs.map((item) => item.definition)
  const plan = input.plan ?? planBase(inputs)
  const byName = (name: string) => definitions.find((item) => item.name === name)!
  const local = resolve(input.python)
  const stage = resolve(input.stage)
  mkdirSync(stage, { recursive: true })
  if (!(input.linkCheck ?? sameDevice)(stage, local)) {
    throw new Error(`暂存目录 ${stage} 和 Python 环境 ${local} 不在同一块磁盘上，没法用硬链接，换一个暂存目录`)
  }
  for (const name of ['base', ...definitions.map((item) => item.name)]) rmSync(join(stage, name), { recursive: true, force: true })

  // 本机环境里的包怎么分。conda 装的 Python 包（pip、setuptools 等）跟着它的 conda 包走。
  const condas = readCondaMeta(local)
  const split = splitLocalConda(condas, plan)
  const condaInfos = new Set(condas.flatMap((item) => item.files.flatMap((file) => /^(.*\.dist-info)\//.exec(file)?.[1] ?? [])))
  const dists = readDists(local).filter((dist) => !condaInfos.has(dist.info))
  const basePip = new Set(plan.pip.map(nameOf))

  // 基础环境：本机环境的硬链接副本，去掉基础环境以外的 conda 包、pip 包和放进各环境的模型。
  const base = join(stage, 'base', 'python')
  mkdirSync(dirname(base), { recursive: true })
  execFileSync('cp', ['-al', local, base])
  const keep = new Set(condas.filter((item) => split.base.has(item.name)).flatMap((item) => item.files))
  const dropConda = condas.filter((item) => !split.base.has(item.name))
  const dropPip = dists.filter((dist) => !basePip.has(dist.name))
  const pythonModels = definitions.flatMap((env) => env.models.filter((model) => model.into === 'python' && model.modelsFrom === 'python'))
  removeFiles(base, pythonModels.map((model) => model.local))
  removeFiles(base, [
    ...dropConda.flatMap((item) => [...item.files.filter((file) => !keep.has(file)), `conda-meta/${item.meta}`]),
    ...dropPip.flatMap((dist) => [...dist.files, dist.info]),
  ])
  removeFiles(base, packageDirs(dropPip, [...keep, ...dists.filter((dist) => basePip.has(dist.name)).flatMap((dist) => dist.files)]))
  const removed = [...dropConda.map((item) => `conda:${item.name}`), ...dropPip.map((dist) => dist.info.split('/').pop()!.slice(0, -'.dist-info'.length))]

  // 各环境自己那层：虚拟环境，独有的 conda 包、pip 包和装进 Python 环境的模型从本机环境链接过来。
  const missing: string[] = []
  const layer = (env: EnvironmentDefinition, skip: Set<string> = new Set()): string => {
    const prefix = join(stage, env.name, 'python')
    writeVenv(prefix, `${CONTAINER_BASE}/bin`, env.python.version)
    for (const item of condas.filter((pkg) => split.layers[env.name]?.has(pkg.name))) {
      linkFiles(local, prefix, [...item.files, `conda-meta/${item.meta}`])
    }
    for (const line of plan.layers[env.name]!.pip.filter((entry) => !skip.has(nameOf(entry)))) {
      const dist = dists.find((item) => item.name === nameOf(line))
      if (!dist) {
        missing.push(`${env.name}：${line}`)
        continue
      }
      linkFiles(local, prefix, dist.files)
      linkTree(join(local, dist.info), join(prefix, dist.info))
    }
    for (const model of env.models.filter((item) => item.into === 'python' && item.modelsFrom === 'python')) {
      if (existsSync(join(local, model.local))) linkTree(join(local, model.local), join(prefix, model.path))
      else missing.push(`${env.name}：模型 ${model.name}（${join(local, model.local)}）`)
    }
    return prefix
  }

  const gsv = byName('gsv')
  const clean = byName('clean')
  const gsvPython = layer(gsv)
  const cleanPython = layer(clean)

  // GSV 源码：去掉清洗用的代码、底模（挂进去）和用户自己训练、产出的东西。
  const gsvRoot = join(stage, 'gsv', 'root')
  const excluded = new Set(gsv.source!.exclude)
  cpSync(input.gsv, gsvRoot, {
    recursive: true,
    filter: (source) => {
      const rel = relative(input.gsv, source)
      if (!rel) return true
      const parts = rel.split('/')
      if (parts.includes('__pycache__')) return false
      return !parts.some((_, index) => excluded.has(parts.slice(0, index + 1).join('/')))
    },
  })
  const pretrained = gsv.models.find((item) => item.name === 'pretrained')!.path
  mkdirSync(join(gsvRoot, pretrained), { recursive: true })

  // 清洗环境的根目录：只有放模型的挂载点。
  const cleanRoot = join(stage, 'clean', 'root')
  for (const model of clean.models) mkdirSync(join(cleanRoot, model.path), { recursive: true })
  const modelPath = (name: string) => clean.models.find((item) => item.name === name)!.path

  const mounts: Mount[] = [
    { host: base, container: CONTAINER_BASE },
    { host: gsvPython, container: `${CONTAINER_ENVS}/gsv/python` },
    { host: gsvRoot, container: `${CONTAINER_ENVS}/gsv/root` },
    { host: resolve(input.pretrained), container: `${CONTAINER_ENVS}/gsv/root/${pretrained}` },
    { host: cleanPython, container: `${CONTAINER_ENVS}/clean/python` },
    { host: cleanRoot, container: `${CONTAINER_ENVS}/clean/root` },
    { host: resolve(input.uvr5), container: `${CONTAINER_ENVS}/clean/root/${modelPath('uvr5')}` },
    { host: resolve(input.asr), container: `${CONTAINER_ENVS}/clean/root/${modelPath('asr')}` },
  ]
  if (input.rvcModels) mounts.push(...stageRvc(input, stage, byName('rvc'), plan, layer))

  // 和构建镜像时一样：环境自己那层不许有基础环境里也有的包。
  for (const env of definitions.filter((item) => existsSync(join(stage, item.name, 'python')))) {
    const shadowed = shadowedPackages(base, join(stage, env.name, 'python'))
    if (shadowed.length) throw new Error(`${env.name} 环境自己那层盖住了基础环境的包：${shadowed.join('、')}`)
  }
  writeFileSync(join(stage, 'mounts.json'), `${JSON.stringify(mounts, null, 2)}\n`)
  return { mounts, removed, missing }
}

/**
 * RVC 环境：和其他环境一样先链接独有的包，再从本地包目录离线装上 RVC 专属的包（只装基础环境里没有的）。
 * 装包时虚拟环境临时指向宿主上的基础环境，装完改回容器里的路径；装包只新增文件，不改动硬链接着的原文件。
 * 源码用插件里搬来的那份；模型逐个只读挂进去。
 */
function stageRvc(
  input: StageInput,
  stage: string,
  rvc: EnvironmentDefinition,
  plan: BasePlan,
  layer: (env: EnvironmentDefinition, skip?: Set<string>) => string,
): Mount[] {
  if (!input.rvcPackages) throw new Error('做 RVC 环境要给 RVC 专属 pip 包的目录（--rvc-packages）')
  const own = new Set(plan.layers.rvc!.pip.map(nameOf))
  const extra = (rvc.build.pipExtra ?? [])
    .flatMap((file) => lockLines(readFileSync(pluginAsset('rvc', file), 'utf8')))
    .filter((line) => own.has(nameOf(line)))
  const python = layer(rvc, new Set(extra.map(nameOf)))

  const hostBin = join(stage, 'base', 'python', 'bin')
  writeVenv(python, hostBin, rvc.python.version)
  const tools = new Set(rvc.build.buildRequires.map(nameOf))
  const hidden = new Set((rvc.build.withoutTorch ?? []).map(nameOf))
  const steps: InstallStep[] = [
    { lines: extra.filter((line) => tools.has(nameOf(line))) },
    { lines: extra.filter((line) => hidden.has(nameOf(line))), hideTorch: true },
    { lines: extra.filter((line) => !tools.has(nameOf(line)) && !hidden.has(nameOf(line))) },
  ]
  try {
    ;(input.install ?? pipInstall)(python, steps, resolve(input.rvcPackages), rvc.build.noBinary)
  } finally {
    writeVenv(python, `${CONTAINER_BASE}/bin`, rvc.python.version)
    retargetScripts(join(python, 'bin'), join(python, 'bin', 'python'), `${CONTAINER_ENVS}/rvc/python/bin/python`)
  }

  const root = join(stage, 'rvc', 'root')
  cpSync(pluginAsset('rvc', 'scripts/vendor/rvc-source'), root, {
    recursive: true,
    filter: (source) => !source.split('/').includes('__pycache__'),
  })
  const mounts: Mount[] = [
    { host: python, container: `${CONTAINER_ENVS}/rvc/python` },
    { host: root, container: `${CONTAINER_ENVS}/rvc/root` },
  ]
  // 挂载点要先在只读挂进去的源码目录里占好位：目录建空目录，文件建空文件。
  for (const model of rvc.models) {
    const host = resolve(input.rvcModels!, model.local)
    if (!existsSync(host)) throw new Error(`RVC 模型不在：${host}`)
    const target = join(root, model.path)
    if (statSync(host).isDirectory()) {
      mkdirSync(target, { recursive: true })
    } else {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, '')
    }
    mounts.push({ host, container: `${CONTAINER_ENVS}/rvc/root/${model.path}` })
  }
  return mounts
}
