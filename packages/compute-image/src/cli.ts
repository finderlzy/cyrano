// 计算容器的命令行：做镜像、用本机已有的环境做挂载目录、单独起停容器、检查容器。
// 本机材料默认都取主仓库根目录 .cache/ 下的（见 local.ts），参数只在放别处时才要给。
//
//   pnpm compute:build                       打镜像 cyrano-compute:dev（只用本机已有的基础镜像，不下载）
//   pnpm compute:stage [-- --python <conda 环境> --gsv <GSV 源码> --pretrained <底模目录> --uvr5 <目录> --asr <目录> --stage <目录>
//                         --rvc-models <RVC 模型目录> --rvc-packages <RVC 专属 pip 包目录>]
//                                            用本机已有的环境做成和镜像同样结构的挂载目录（基础环境加三份虚拟环境）；RVC 模型目录在才做 RVC 环境
//   pnpm compute:start [-- --port 3300]      单独起计算容器：只读挂环境和模型，不挂用户数据
//   pnpm compute:stop                        停掉
//   pnpm compute:check [-- --url <地址>]     检查容器挂了什么、每份环境里有什么没什么
//   pnpm models:sources                      逐个检查模型清单里每个文件的每处下载来源还在不在、大小对不对（只取几个字节，不下载）
//   pnpm models:export -- <文件> [--tag 镜像]  把缓存卷里已下好的模型打成离线包
//   pnpm models:import -- <文件> [--tag 镜像]  把离线包导进缓存卷，逐个文件核对大小和校验值
//
// 下面几条是做真正的计算容器镜像（环境和模型都在里面）：
//   pnpm compute:wheels [-- --dir <轮子目录> --pip <有 pip 的 Python> --pypi <软件源> --torch-index <软件源>]
//                                            按三份环境的锁定文件把 pip 包的轮子下到一个本地目录（三份环境共用）
//   pnpm compute:verify [-- --models-from <GSV 源码目录> --rvc-models-from <RVC 模型目录> --python-from <conda 环境> --quick]
//                                            按清单核对本机的模型文件，不生成任何东西
//   pnpm compute:context [-- --models-from ... --rvc-models-from ... --python-from ... --out <目录> --micromamba <文件>]
//                                            核对后生成构建上下文（Dockerfile、锁定文件、源码、模型的硬链接）
//   pnpm compute:image [-- --models-from ... --rvc-models-from ... --python-from ... --wheels <轮子目录> --out <目录> --conda-mirror <地址> --apt <地址>]
//                                            生成构建上下文并构建镜像 cyrano-compute:latest（也打上编排文件里的名字）；构建期间起一个只读的轮子服务（--wheels-port，默认 3390）
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { checkEnvironments, checkMounts } from './check'
import { buildRequiresLines, checkWheels, loadBuildInputs, makeBuildContext, pipLockLines, planBase, verifyModels, withLibraries, type BuildInput, type BuildRoots } from './build'
import { MICROMAMBA, OFFICIAL } from './pins'
import { pipDownloadArgs, startWheelServer } from './wheels'
import { containerManifest, dockerRunArgs, gpuArgs, loadDefinitions, type Mount } from './index'
import { stageLocal } from './stage'
import { candidatesFor, defaultEndpoints, ModelStore } from '@cyrano/compute-agent'
import { cacheLayout } from './local'
import { composeImage } from './compose'

const local = cacheLayout()

// pnpm 会把单独的 -- 原样传进来，先去掉，否则后面的参数都被当成位置参数。
const { positionals, values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  allowPositionals: true,
  options: {
    tag: { type: 'string', default: 'cyrano-compute:dev' },
    name: { type: 'string', default: 'cyrano-compute' },
    port: { type: 'string', default: '3300' },
    stage: { type: 'string', default: local.stage },
    python: { type: 'string', default: local.python },
    gsv: { type: 'string', default: local.gsvSource },
    pretrained: { type: 'string' },
    uvr5: { type: 'string' },
    asr: { type: 'string' },
    'rvc-models': { type: 'string' },
    'rvc-packages': { type: 'string', default: local.rvcPackages },
    url: { type: 'string' },
    'models-from': { type: 'string', default: local.gsvSource },
    'rvc-models-from': { type: 'string', default: local.rvcModels },
    'python-from': { type: 'string', default: local.python },
    out: { type: 'string', default: local.context },
    dir: { type: 'string', default: local.wheels },
    wheels: { type: 'string', default: local.wheels },
    pip: { type: 'string', default: join(local.python, 'bin', 'python') },
    pypi: { type: 'string' },
    'torch-index': { type: 'string' },
    'conda-mirror': { type: 'string' },
    apt: { type: 'string' },
    micromamba: { type: 'string' },
    'wheels-port': { type: 'string', default: '3390' },
    quick: { type: 'boolean', default: false },
  },
})

const here = fileURLToPath(new URL('..', import.meta.url))
const agentEntry = fileURLToPath(new URL('../../compute-agent/src/main.ts', import.meta.url))

async function buildImage() {
  const context = mkdtempSync(join(tmpdir(), 'cyrano-compute-image-'))
  try {
    await build({
      entryPoints: [agentEntry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      outfile: join(context, 'agent.mjs'),
      logLevel: 'warning',
    })
    // 环境清单和正式镜像的一样：库路径也按基础环境的划分算。
    const inputs = loadBuildInputs()
    const locks = Object.fromEntries(inputs.map((input) => [input.definition.name, input.locks]))
    const manifest = containerManifest(inputs.map((input) => input.definition), withLibraries(planBase(inputs)), locks)
    writeFileSync(join(context, 'environments.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    copyFileSync(join(here, 'Dockerfile'), join(context, 'Dockerfile'))
    execFileSync('docker', ['build', '-t', values.tag!, context], { stdio: 'inherit' })
    console.log(`镜像已做好：${values.tag}`)
  } finally {
    rmSync(context, { recursive: true, force: true })
  }
}

function stage() {
  const gsv = values.gsv!
  for (const [key, what] of [['python', 'GSV 的 conda 环境'], ['gsv', 'GSV 源码']] as const) {
    if (!existsSync(values[key]!)) throw new Error(`找不到${what}：${values[key]}，放在别处时用 --${key} 指定`)
  }
  // RVC 模型目录没指定时，默认目录在才做 RVC 环境。
  const rvcModels = values['rvc-models'] ?? (existsSync(local.rvcModels) ? local.rvcModels : undefined)
  const result = stageLocal({
    stage: values.stage!,
    python: values.python!,
    gsv,
    pretrained: values.pretrained ?? join(gsv, 'GPT_SoVITS', 'pretrained_models'),
    uvr5: values.uvr5 ?? join(gsv, 'tools', 'uvr5', 'uvr5_weights'),
    asr: values.asr ?? join(gsv, 'tools', 'asr', 'models'),
    rvcModels,
    rvcPackages: values['rvc-packages'],
  })
  console.log(`已做好挂载目录：${values.stage}`)
  console.log(`基础环境里去掉了本机环境的 ${result.removed.length} 个包（不属于基础环境的）`)
  if (result.missing.length) console.log(`本机环境里没有、各环境因此缺的：\n  ${result.missing.join('\n  ')}`)
  for (const mount of result.mounts) console.log(`  ${mount.host} -> ${mount.container}（只读）`)
}

async function waitHealthy(url: string) {
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      const response = await fetch(`${url}/health`)
      if (response.ok) return (await response.json()) as unknown
    } catch {
      // 还没起来。
    }
    if (Date.now() > deadline) throw new Error(`计算容器 60 秒内没有起来：${url}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

async function start() {
  const file = join(values.stage!, 'mounts.json')
  if (!existsSync(file)) throw new Error(`还没有做挂载目录（${file}），先运行 pnpm compute:stage`)
  const mounts = JSON.parse(readFileSync(file, 'utf8')) as Mount[]
  execFileSync('docker', ['rm', '-f', values.name!], { stdio: 'ignore' })
  const args = dockerRunArgs({ image: values.tag!, name: values.name!, port: Number(values.port), mounts, gpu: gpuArgs() })
  execFileSync('docker', args, { stdio: 'inherit' })
  const url = `http://127.0.0.1:${values.port}`
  console.log(JSON.stringify(await waitHealthy(url), null, 2))
  console.log(`计算容器已起来：${url}`)
}

async function check() {
  const url = values.url ?? `http://127.0.0.1:${values.port}`
  let ok = true
  try {
    const mounts = checkMounts(values.name!)
    console.log('容器的挂载：')
    for (const mount of mounts.mounts) console.log(`  ${mount.type} ${mount.source} -> ${mount.destination}${mount.readOnly ? '（只读）' : '（可写）'}`)
    for (const problem of mounts.problems) console.log(`  问题：${problem}`)
    ok &&= mounts.ok
  } catch (error) {
    console.log(`没法查看容器 ${values.name} 的挂载：${error instanceof Error ? error.message : error}`)
  }
  for (const report of await checkEnvironments(url, loadDefinitions())) {
    console.log(`环境 ${report.environment}：${report.ok ? '通过' : '没通过'}`)
    console.log(`  ${JSON.stringify(report.found)}`)
    for (const problem of report.problems) console.log(`  问题：${problem}`)
    ok &&= report.ok
  }
  if (!ok) process.exitCode = 1
}

const required = (key: keyof typeof values) => {
  const value = values[key]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${key}`)
  return value
}
const roots = (): BuildRoots => ({
  source: required('models-from'),
  python: values['python-from'],
  rvcModels: values['rvc-models-from'],
})

// micromamba 先放在本地缓存里，下过且校验值对就不再下。
async function ensureMicromamba(): Promise<string> {
  if (values.micromamba) return values.micromamba
  const dir = local.tools
  const file = join(dir, `micromamba-${MICROMAMBA.version}`)
  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
  if (existsSync(file) && sha(file) === MICROMAMBA.sha256) return file
  mkdirSync(dir, { recursive: true })
  console.log(`下载 micromamba ${MICROMAMBA.version}（${(MICROMAMBA.size / 1048576).toFixed(0)} MB）…`)
  const response = await fetch(MICROMAMBA.url)
  if (!response.ok || !response.body) throw new Error(`下载 micromamba 失败：${response.status}`)
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(file))
  if (sha(file) !== MICROMAMBA.sha256) {
    rmSync(file, { force: true })
    throw new Error('micromamba 的校验值不对，已删除')
  }
  return file
}

async function verify() {
  let ok = true
  for (const input of loadBuildInputs()) {
    for (const model of input.definition.models) {
      const base =
        model.modelsFrom === 'python'
          ? values['python-from']
          : model.modelsFrom === 'rvcModels'
            ? values['rvc-models-from']
            : input.sourceDir ?? values['models-from']
      if (!base) throw new Error(`缺少参数 --${model.modelsFrom === 'python' ? 'python-from' : 'models-from'}`)
      const started = Date.now()
      const report = await verifyModels(input.locks[model.name]!, join(base, model.local), { deep: !values.quick })
      console.log(
        `${report.ok ? '通过' : '没通过'}  ${input.definition.name}/${model.name}：${report.checked}/${input.locks[model.name]!.files.length} 个文件，${(report.bytes / 1048576).toFixed(0)} MB，${((Date.now() - started) / 1000).toFixed(1)} 秒`,
      )
      for (const problem of report.problems) console.log(`    ${problem}`)
      ok &&= report.ok
    }
  }
  if (!ok) process.exitCode = 1
}

async function bundleAgent(dir: string): Promise<string> {
  const outfile = join(dir, 'agent.mjs')
  await build({ entryPoints: [agentEntry], bundle: true, platform: 'node', format: 'esm', target: 'node24', outfile, logLevel: 'warning' })
  return outfile
}

async function context(out: string, keepTemp?: string[]) {
  const temp = mkdtempSync(join(tmpdir(), 'cyrano-compute-agent-'))
  keepTemp?.push(temp)
  const result = await makeBuildContext({
    inputs: loadBuildInputs(),
    roots: roots(),
    out,
    agentFile: await bundleAgent(temp),
    micromamba: await ensureMicromamba(),
    // 基础环境的 pip 包按轮子大小分层；没有轮子目录就只分一层。
    wheels: values.wheels && existsSync(values.wheels) ? values.wheels : undefined,
    deep: !values.quick,
    log: (message) => console.log(message),
  })
  rmSync(temp, { recursive: true, force: true })
  if (result.problems.length) {
    for (const problem of result.problems) console.error(`问题：${problem}`)
    throw new Error('模型核对没通过，没有生成构建上下文')
  }
  console.log(`构建上下文已生成：${out}`)
}

/** 一份环境要的轮子：锁定的包加上源码包编译时要先装的构建依赖。 */
function wheelLines(input: BuildInput): string[] {
  const pip = pipLockLines(input)
  return [...pip, ...buildRequiresLines(input.definition, pip).filter((line) => !pip.includes(line))]
}

function wheels() {
  const dir = required('dir')
  mkdirSync(dir, { recursive: true })
  const temp = mkdtempSync(join(tmpdir(), 'cyrano-wheels-'))
  try {
    for (const input of loadBuildInputs()) {
      const lock = join(temp, `${input.definition.name}.txt`)
      writeFileSync(lock, `${wheelLines(input).join('\n')}\n`)
      console.log(`下载 ${input.definition.name} 环境的轮子到 ${dir} …`)
      execFileSync(
        required('pip'),
        [
          '-m',
          'pip',
          ...pipDownloadArgs({
            dir,
            constraint: lock,
            requirements: lock,
            noBinary: input.definition.build.noBinary,
            pypi: values.pypi ?? OFFICIAL.pypi,
            torchIndex: values['torch-index'] ?? input.definition.build.torchIndex,
          }),
        ],
        { stdio: 'inherit', env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1' } },
      )
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  console.log(`轮子目录：${dir}（${readdirSync(dir).length} 个文件，${(readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0) / 1073741824).toFixed(2)} GB）`)
}

async function image() {
  const out = required('out')
  // 先核对轮子目录：缺的包要到构建进行到那份环境时才报错，那时前面几层已经白做了。
  const files = readdirSync(required('wheels'))
  const missing = loadBuildInputs().flatMap((input) => checkWheels(wheelLines(input), files).map((line) => `${input.definition.name}：${line}`))
  if (missing.length) throw new Error(`轮子目录里缺这些包，先运行 pnpm compute:wheels：\n${missing.join('\n')}`)
  await context(out)
  // 轮子不进构建上下文，构建期间由这个只读的小服务提供；容器经 host.docker.internal 访问宿主。
  // 端口固定：轮子地址是构建参数，每次不一样会让后面各层的缓存都失效，改一份环境就得从基础环境重建。
  const server = await startWheelServer(required('wheels'), { host: '0.0.0.0', port: Number(values['wheels-port']) })
  try {
    const args = ['build', '--add-host', 'host.docker.internal:host-gateway', '--build-arg', `WHEELS_URL=http://host.docker.internal:${server.port}`]
    if (values['conda-mirror']) args.push('--build-arg', `CONDA_MIRROR=${values['conda-mirror']}`)
    // 装 curl 要用 apt 软件源；和服务器镜像一样，地址用 http，装包前镜像里还没有根证书。
    if (values.apt) args.push('--build-arg', `APT_MIRROR=${values.apt}`)
    args.push('-t', 'cyrano-compute:latest', '-t', composeImage('compute'), out)
    // 轮子服务在本进程里，构建期间事件循环必须空着，不能用同步的 execFileSync。
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', args, { stdio: 'inherit' })
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`docker build 失败，退出码 ${code}`))))
    })
    console.log(`镜像已做好：cyrano-compute:latest，也打上了编排文件里的名字 ${composeImage('compute')}`)
  } finally {
    await server.close()
  }
}

// 检查清单里每个文件的每处来源：能连上、大小对。有一个文件所有来源都不行就算没通过。
async function sources() {
  let ok = true
  const inputs = loadBuildInputs()
  const store = new ModelStore({ cacheDir: '/nonexistent', environments: {} })
  for (const input of inputs) {
    for (const model of input.definition.models) {
      const lock = input.locks[model.name]
      if (!lock?.sources?.length) continue
      const spec = { title: lock.title ?? model.name, path: model.path, sources: lock.sources, files: lock.files }
      for (const file of lock.files) {
        const results: string[] = []
        let good = 0
        for (const candidate of candidatesFor(spec, file, defaultEndpoints)) {
          try {
            const size = await store.probe(candidate)
            const fine = size === file.size
            if (fine) good++
            results.push(`${fine ? '可用' : `大小不对（${size}）`} ${candidate.label}${candidate.member ? '（zip 包里）' : ''}`)
          } catch (error) {
            results.push(`不可用 ${candidate.label}${candidate.member ? '（zip 包里）' : ''}：${error instanceof Error ? error.message : error}`)
          }
        }
        console.log(`${good ? '通过' : '没通过'}  ${input.definition.name}/${model.name}/${file.path}（${good} 处可用）\n    ${results.join('\n    ')}`)
        ok &&= good > 0
      }
    }
  }
  if (!ok) process.exitCode = 1
}

// 离线包的导出导入在容器里做（缓存卷在容器里）：起一个一次性容器，挂上缓存卷和放离线包的目录。
function pack(action: 'export' | 'import') {
  const file = positionals[1]
  if (!file) throw new Error(`用法：models:${action} -- <离线包文件>`)
  // pnpm --filter 会把工作目录换成包目录，相对路径要按用户敲命令的目录算。
  const full = resolve(process.env.INIT_CWD ?? process.cwd(), file)
  const dir = dirname(full)
  const user = action === 'export' && process.getuid ? ['--user', `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`] : []
  execFileSync(
    'docker',
    ['run', '--rm', ...user, '-v', 'cyrano-compute-cache:/var/cyrano/cache', '-v', `${dir}:/pack`, values.tag!, 'node', '/opt/cyrano/agent.mjs', 'models', action, `/pack/${basename(full)}`],
    { stdio: 'inherit' },
  )
}

const commands: Record<string, () => unknown> = {
  sources,
  'models-export': () => pack('export'),
  'models-import': () => pack('import'),
  build: buildImage,
  wheels,
  verify,
  context: async () => context(required('out')),
  image,
  stage,
  start,
  stop: () => execFileSync('docker', ['rm', '-f', values.name!], { stdio: 'inherit' }),
  check,
}
const command = commands[positionals[0] ?? '']
if (!command) {
  console.error(`用法：cli.ts ${Object.keys(commands).join('|')}`)
  process.exit(2)
}
await command()
