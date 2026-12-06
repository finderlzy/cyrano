// 计算容器镜像的组装：环境定义来自用到它的插件，环境清单写死容器里的路径，起容器时不挂用户数据。
// 本机开发用的挂载目录见 stage.test.ts。
import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CONTAINER_BASE, CONTAINER_ENVS, containerManifest, dockerRunArgs, loadDefinitions } from '../../src/index'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-image-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function write(path: string, content = 'x') {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

describe('环境定义', () => {
  it('由用到它的插件交来：GSV 环境来自 GSV 适配插件，清洗环境来自数据集插件', () => {
    const definitions = loadDefinitions()
    expect(definitions.map((item) => item.name)).toEqual(['gsv', 'clean', 'rvc'])
    const gsv = definitions.find((item) => item.name === 'gsv')!
    expect(gsv.source?.exclude).toEqual(expect.arrayContaining(['tools/uvr5', 'tools/asr', 'tools/slicer2.py']))
    expect(gsv.python.exclude).toEqual(expect.arrayContaining(['funasr', 'faster-whisper']))
    expect(gsv.check.forbiddenModules).toEqual(expect.arrayContaining(['funasr', 'faster_whisper']))
    const clean = definitions.find((item) => item.name === 'clean')!
    expect(clean.check.modules).toEqual(expect.arrayContaining(['funasr', 'faster_whisper']))
    const rvc = definitions.find((item) => item.name === 'rvc')!
    expect(rvc.python.version).toBe('3.10')
    // 模型按需下载，不在“必须有的文件”里；单个文件的模型标了 file。
    expect(rvc.requires.filter((path) => /\.(pt|pth)$/.test(path))).toEqual([])
    expect(rvc.models.filter((model) => model.file).map((model) => model.name)).toEqual(['hubert', 'rmvpe'])
    expect(rvc.check.forbiddenModules).toEqual(expect.arrayContaining(['parselmouth', 'gradio']))
  })

  it('环境清单写的是计算容器里的路径，变量里的 {root} 换成环境根目录', () => {
    const manifest = containerManifest(loadDefinitions())
    expect(manifest.environments.gsv).toMatchObject({
      python: `${CONTAINER_ENVS}/gsv/python/bin/python`,
      root: `${CONTAINER_ENVS}/gsv/root`,
      pythonPath: ['', 'GPT_SoVITS', 'GPT_SoVITS/BigVGAN', 'tools'],
    })
    expect(manifest.environments.gsv!.requires).toEqual(expect.arrayContaining(['api_v2.py']))
    expect(manifest.environments.gsv!.requires!.filter((path) => path.includes('pretrained_models'))).toEqual([])
    expect(manifest.environments.clean!.vars).toEqual({ CYRANO_MODELS: `${CONTAINER_ENVS}/clean/root/models` })
  })

  it('自己那层留有 conda 包的环境（GSV 的 ffmpeg）带上库路径：先找自己那层，再找基础环境；其余环境不加', () => {
    const manifest = containerManifest(loadDefinitions(), ['gsv'])
    expect(manifest.environments.gsv!.vars!.LD_LIBRARY_PATH).toBe(`${CONTAINER_ENVS}/gsv/python/lib:${CONTAINER_BASE}/lib`)
    expect(manifest.environments.clean!.vars).toEqual({ CYRANO_MODELS: `${CONTAINER_ENVS}/clean/root/models` })
  })

  it('GSV 环境的 NLTK 数据在启动时复制到 NLTK 默认会找的系统位置，{python} 换成 Python 环境的前缀', () => {
    const manifest = containerManifest(loadDefinitions())
    expect(manifest.environments.gsv!.copies).toEqual([{ from: `${CONTAINER_ENVS}/gsv/python/nltk_data`, to: '/usr/local/share/nltk_data' }])
    expect(manifest.environments.clean!.copies).toBeUndefined()
  })
})

describe('单独起计算容器', () => {
  it('只读挂环境、模型缓存用自己的卷、只在本机地址上开端口；不挂任何用户数据', () => {
    const args = dockerRunArgs({
      image: 'cyrano-compute:dev',
      name: 'cyrano-compute',
      port: 3300,
      mounts: [{ host: '/stage/gsv/python', container: `${CONTAINER_ENVS}/gsv/python` }],
      gpu: [],
    })
    expect(args).toEqual([
      'run', '-d', '--rm', '--name', 'cyrano-compute',
      '-p', '127.0.0.1:3300:3300',
      '--shm-size', '2g',
      '-v', 'cyrano-compute-cache:/var/cyrano/cache',
      '-v', `/stage/gsv/python:${CONTAINER_ENVS}/gsv/python:ro`,
      'cyrano-compute:dev',
    ])
  })

  it('共享内存放大到 2g（默认的 64MB 不够训练的数据加载用）', () => {
    const args = dockerRunArgs({ image: 'i', name: 'n', port: 1, mounts: [], gpu: [] })
    expect(args).toContain('--shm-size')
    expect(args[args.indexOf('--shm-size') + 1]).toBe('2g')
  })

  it('带上显卡设备', () => {
    const args = dockerRunArgs({ image: 'i', name: 'n', port: 1, mounts: [], gpu: ['--device', '/dev/nvidia0'] })
    expect(args.slice(-3)).toEqual(['--device', '/dev/nvidia0', 'i'])
  })
})

it('硬链接在测试目录里可用（前提）', () => {
  write(join(dir, 'a'))
  linkSync(join(dir, 'a'), join(dir, 'b'))
  expect(statSync(join(dir, 'b')).nlink).toBe(2)
})

describe('环境检查脚本', () => {
  const script = new URL('../../scripts/env_check.py', import.meta.url).pathname
  const run = (spec: object, root: string) => {
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec))
    const out = execFileSync('python3', ['-s', script, join(dir, 'spec.json'), root], { encoding: 'utf8' })
    return JSON.parse(out.trim().split('\n').pop()!)
  }

  it('查出不该有的代码、模型和模块，缺的文件和模块', () => {
    const root = join(dir, 'gsv')
    write(join(root, 'api_v2.py'))
    write(join(root, 'tools', 'uvr5', 'vr.py'))
    write(join(root, 'deep', 'VR-DeEchoDeReverb.pth'))
    const report = run(
      {
        modules: ['json', 'no_such_module_x'],
        forbiddenModules: ['os'],
        forbiddenPaths: ['tools/uvr5', 'tools/asr'],
        forbiddenFiles: ['VR-DeEchoDeReverb.pth'],
        requires: ['api_v2.py', 'missing.ckpt'],
      },
      root,
    )
    expect(report.ok).toBe(false)
    expect(report.problems).toEqual(
      expect.arrayContaining([
        '缺少模块：no_such_module_x',
        '不该有的模块：os',
        '不该有的代码：tools/uvr5',
        '缺少：missing.ckpt',
        `不该有的模型：${join(root, 'deep', 'VR-DeEchoDeReverb.pth')}`,
      ]),
    )
    expect(report.problems.join()).not.toContain('tools/asr')
  })

  it('环境自己那层盖住了基础环境的包也算问题（不在虚拟环境里跑时没有基础环境，不查）', () => {
    const root = join(dir, 'clean')
    write(join(root, 'a'))
    expect(run({}, root)).toMatchObject({ ok: true, problems: [] })
  })

  it('都对就通过', () => {
    const root = join(dir, 'clean')
    write(join(root, 'models', 'a.bin'))
    const spec = { modules: ['json'], forbiddenModules: [], forbiddenPaths: ['api_v2.py'], forbiddenFiles: ['x.pth'], requires: ['models/a.bin'] }
    expect(run(spec, root)).toMatchObject({ ok: true, problems: [] })
  })
})

describe('不许盖住基础环境的检查脚本', () => {
  const script = new URL('../../scripts/layer_check.py', import.meta.url).pathname
  const run = (env: string, base: string) => {
    try {
      return { code: 0, out: JSON.parse(execFileSync('python3', ['-s', script, env, base], { encoding: 'utf8' })) }
    } catch (error) {
      const failed = error as { status: number; stdout: string }
      return { code: failed.status, out: JSON.parse(failed.stdout) }
    }
  }
  const info = (prefix: string, entry: string) => write(join(prefix, 'lib', 'python3.10', 'site-packages', entry, 'METADATA'))

  it('两边都有同名的包就以 1 退出并列出来：pip 包名大小写和 - _ . 不分，conda 包按 conda-meta 的名字', () => {
    const base = join(dir, 'base')
    const env = join(dir, 'env')
    info(base, 'torch-2.11.0+cu128.dist-info')
    info(base, 'PyYAML-6.0.dist-info')
    write(join(base, 'conda-meta', 'libzlib-1.3.2-h0_0.json'), '{}')
    info(env, 'pyyaml-5.0.dist-info')
    info(env, 'numpy-1.26.4.dist-info')
    write(join(env, 'conda-meta', 'libzlib-1.3.1-h1_0.json'), '{}')
    write(join(env, 'conda-meta', 'ffmpeg-8.1.2-gpl_h0_0.json'), '{}')
    expect(run(env, base)).toEqual({ code: 1, out: { prefix: env, shadowed: ['conda:libzlib', 'pyyaml'] } })
  })

  it('没有同名的包就通过', () => {
    const base = join(dir, 'base')
    const env = join(dir, 'env')
    info(base, 'torch-2.11.0.dist-info')
    info(env, 'numpy-1.26.4.dist-info')
    expect(run(env, base)).toEqual({ code: 0, out: { prefix: env, shadowed: [] } })
  })
})
