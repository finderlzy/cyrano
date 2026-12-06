// 本机开发用的计算容器目录：结构和正式镜像一样，基础环境加三份虚拟环境。
// 基础环境是本机环境的硬链接副本去掉基础环境以外的包；各环境只放自己独有的包（硬链接），虚拟环境指向容器里的基础环境。
// 这里用小文件造一个假的本机 conda 环境，基础环境和各环境装什么直接给定，不依赖真实的锁定文件。
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BasePlan } from '../../src/build'
import { CONTAINER_BASE, CONTAINER_ENVS } from '../../src/index'
import {
  condaClosure,
  readCondaMeta,
  removeDistributions,
  shadowedPackages,
  splitLocalConda,
  stageLocal,
  type InstallStep,
  type LocalConda,
} from '../../src/stage'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-stage-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function write(path: string, content = 'x') {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

const SITE = 'lib/python3.10/site-packages'
const conda = (name: string) => `https://conda.anaconda.org/conda-forge/linux-64/${name}.conda#0`

// 一个 pip 包：模块文件、dist-info 和 RECORD（含一个装到 bin 的命令）。
function dist(prefix: string, name: string, version: string, module = name) {
  const info = `${name}-${version}.dist-info`
  write(join(prefix, SITE, module, '__init__.py'))
  write(join(prefix, 'bin', `${module}-cli`))
  write(join(prefix, SITE, info, 'RECORD'), [`${module}/__init__.py,,`, `${info}/RECORD,,`, `../../../bin/${module}-cli,,`].join('\n'))
}

// 一个 conda 包：conda-meta 里的记录和它装的文件。
function condaPackage(prefix: string, name: string, version: string, depends: string[], files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) write(join(prefix, file), content)
  write(join(prefix, 'conda-meta', `${name}-${version}-h0_0.json`), JSON.stringify({ name, depends, files: Object.keys(files) }))
}

// 假的本机 GSV conda 环境：python 和它的依赖、ffmpeg、编译工具、本机另装的工具，以及几个 pip 包。
function localEnv() {
  const python = join(dir, 'conda', 'envs', 'gsv')
  condaPackage(python, 'python', '3.10.22', ['libzlib >=1.3', '__glibc >=2.17', 'pip'], { 'bin/python3.10': '#!/bin/sh\n', [`lib/python3.10/os.py`]: '' })
  condaPackage(python, 'libzlib', '1.3.2', [], { 'lib/libz.so.1': 'z' })
  condaPackage(python, 'pip', '26.2', ['python'], { [`${SITE}/pip/__init__.py`]: '', [`${SITE}/pip-26.2.dist-info/RECORD`]: '' })
  condaPackage(python, 'ffmpeg', '7.1.0', ['libzlib', 'x264'], { 'bin/ffmpeg': 'ff', 'lib/libavcodec.so.61': 'av' })
  symlinkSync('libavcodec.so.61', join(python, 'lib', 'libavcodec.so'))
  // 符号链接也记在 ffmpeg 的文件清单里。
  const ffmpegMeta = join(python, 'conda-meta', 'ffmpeg-7.1.0-h0_0.json')
  const meta = JSON.parse(readFileSync(ffmpegMeta, 'utf8'))
  writeFileSync(ffmpegMeta, JSON.stringify({ ...meta, files: [...meta.files, 'lib/libavcodec.so'] }))
  // conda 的 Python 带的 python3.1 -> python3.10 链接。
  symlinkSync('python3.10', join(python, 'lib', 'python3.1'))
  condaPackage(python, 'x264', '164', [], { 'lib/libx264.so.164': 'x' })
  condaPackage(python, 'cmake', '3.31', ['libzlib'], { 'bin/cmake': 'c' })
  condaPackage(python, 'unzip', '6.0', [], { 'bin/unzip': 'u' })
  dist(python, 'torch', '2.11.0')
  dist(python, 'numpy', '1.26.4')
  dist(python, 'opencc', '1.1.9')
  dist(python, 'funasr', '1.4.28')
  dist(python, 'faster_whisper', '1.2.1')
  dist(python, 'pyopenjtalk', '0.4.1')
  dist(python, 'leftover', '0.1')
  // 包运行时写进自己目录的文件，不在 RECORD 里。
  write(join(python, SITE, 'leftover', 'launches.json'))
  // 装进 GSV 那层 Python 环境的模型：NLTK 数据和 pyopenjtalk 的词典（不在 RECORD 里）。
  write(join(python, 'nltk_data', 'corpora', 'cmudict.zip'))
  write(join(python, SITE, 'pyopenjtalk', 'open_jtalk_dic_utf_8-1.11', 'sys.dic'))
  return python
}

const plan: BasePlan = {
  conda: [conda('python-3.10.22-h0_0'), conda('libzlib-1.3.2-h0_0')],
  pip: ['torch==2.11.0'],
  layers: {
    gsv: { conda: [conda('ffmpeg-8.1.2-h0_0'), conda('cmake-4.5.1-h0_0')], pip: ['numpy==1.26.4', 'opencc==1.1.9', 'pyopenjtalk==0.4.1', 'g2p-en==2.1.0'], tools: ['cmake'] },
    clean: { conda: [], pip: ['funasr==1.4.28', 'faster-whisper==1.2.1'], tools: [] },
    rvc: {
      conda: [conda('ffmpeg-8.1.2-h0_0'), conda('cmake-4.5.1-h0_0')],
      pip: ['numpy==1.26.4', 'funasr==1.4.28', 'cython==0.29.37', 'fairseq==0.12.2', 'pyworld==0.3.2', 'faiss-cpu==1.7.3'],
      tools: ['cmake'],
    },
  },
}

function sources() {
  const python = localEnv()
  const gsv = join(dir, 'GPT-SoVITS')
  for (const file of ['api_v2.py', 'GPT_SoVITS/s1_train.py', 'tools/my_utils.py', 'tools/slicer2.py', 'tools/uvr5/vr.py', 'tools/asr/funasr_asr.py', 'GPT_weights_v2Pro/mine.ckpt', 'logs/x.log', '.git/HEAD', 'GPT_SoVITS/pretrained_models/s1v3.ckpt']) {
    write(join(gsv, file))
  }
  const uvr5 = join(dir, 'uvr5')
  write(join(uvr5, 'VR-DeEchoDeReverb.pth'))
  const asr = join(dir, 'asr')
  write(join(asr, 'faster-whisper-large-v3', 'model.bin'))
  return { python, gsv, pretrained: join(gsv, 'GPT_SoVITS', 'pretrained_models'), uvr5, asr, plan }
}

const ino = (path: string) => statSync(path).ino

describe('本机 conda 包的划分', () => {
  const pkg = (name: string, depends: string[] = []): LocalConda => ({ name, meta: `${name}-1-h0.json`, depends, files: [] })

  it('沿依赖找本机有的包；本机没有的根和虚拟包跳过', () => {
    const packages = [pkg('python', ['sqlite', '__glibc', 'pip']), pkg('sqlite', ['libzlib']), pkg('libzlib'), pkg('pip', ['python']), pkg('other')]
    expect(condaClosure(packages, ['python', 'libsqlite'])).toEqual(new Set(['python', 'sqlite', 'libzlib', 'pip']))
  })

  it('基础环境是 python 的依赖闭包；环境自己那层是独有包的闭包去掉基础环境的，构建工具不算；够不着的哪里都不放', () => {
    const packages = [pkg('python', ['libzlib']), pkg('libzlib'), pkg('ffmpeg', ['libzlib', 'dav1d']), pkg('dav1d'), pkg('cmake', ['libuv']), pkg('libuv'), pkg('unzip')]
    const split = splitLocalConda(packages, plan)
    expect(split.base).toEqual(new Set(['python', 'libzlib']))
    expect(split.layers.gsv).toEqual(new Set(['ffmpeg', 'dav1d']))
    expect(split.layers.clean).toEqual(new Set())
  })
})

describe('用本机已有的环境做成挂进计算容器的目录', () => {
  it('基础环境：本机环境的硬链接副本，只留基础环境的 conda 包和 pip 包；本机环境原样不动', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    const result = stageLocal({ stage, ...input })
    const base = join(stage, 'base', 'python')
    expect(ino(join(base, SITE, 'torch', '__init__.py'))).toBe(ino(join(input.python, SITE, 'torch', '__init__.py')))
    for (const kept of ['bin/python3.10', 'lib/libz.so.1', `${SITE}/pip/__init__.py`, 'conda-meta/python-3.10.22-h0_0.json']) {
      expect(existsSync(join(base, kept)), kept).toBe(true)
    }
    for (const gone of [`${SITE}/numpy`, `${SITE}/funasr`, `${SITE}/leftover`, `${SITE}/pyopenjtalk`, 'bin/ffmpeg', 'bin/cmake', 'bin/unzip', 'lib/libavcodec.so', 'nltk_data', 'conda-meta/ffmpeg-7.1.0-h0_0.json']) {
      expect(existsSync(join(base, gone)), gone).toBe(false)
    }
    expect(result.removed).toEqual(expect.arrayContaining(['conda:ffmpeg', 'conda:cmake', 'conda:unzip', 'numpy-1.26.4', 'leftover-0.1']))
    // 本机环境不动。
    expect(existsSync(join(input.python, SITE, 'numpy', '__init__.py'))).toBe(true)
    expect(existsSync(join(input.python, 'bin', 'ffmpeg'))).toBe(true)
  })

  it('每份环境是虚拟环境：解释器和 pyvenv.cfg 指向容器里的基础环境，看得到它的包', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    stageLocal({ stage, ...input })
    for (const env of ['gsv', 'clean']) {
      const prefix = join(stage, env, 'python')
      expect(readFileSync(join(prefix, 'pyvenv.cfg'), 'utf8')).toBe(`home = ${CONTAINER_BASE}/bin\ninclude-system-site-packages = true\nversion = 3.10\n`)
      expect(readlinkSync(join(prefix, 'bin', 'python'))).toBe(`${CONTAINER_BASE}/bin/python3.10`)
      expect(readlinkSync(join(prefix, 'bin', 'python3'))).toBe('python')
    }
  })

  it('GSV 那层：独有的 pip 包、conda 包（连同依赖）和装进 Python 环境的模型硬链接过来；构建工具和基础环境的包不在', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    const result = stageLocal({ stage, ...input })
    const prefix = join(stage, 'gsv', 'python')
    expect(ino(join(prefix, SITE, 'numpy', '__init__.py'))).toBe(ino(join(input.python, SITE, 'numpy', '__init__.py')))
    expect(existsSync(join(prefix, SITE, 'opencc-1.1.9.dist-info', 'RECORD'))).toBe(true)
    expect(existsSync(join(prefix, 'bin', 'numpy-cli'))).toBe(true)
    expect(ino(join(prefix, 'bin', 'ffmpeg'))).toBe(ino(join(input.python, 'bin', 'ffmpeg')))
    expect(existsSync(join(prefix, 'lib', 'libx264.so.164'))).toBe(true)
    expect(lstatSync(join(prefix, 'lib', 'libavcodec.so')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(prefix, 'lib', 'libavcodec.so'))).toBe('libavcodec.so.61')
    expect(existsSync(join(prefix, 'conda-meta', 'ffmpeg-7.1.0-h0_0.json'))).toBe(true)
    expect(existsSync(join(prefix, 'nltk_data', 'corpora', 'cmudict.zip'))).toBe(true)
    expect(existsSync(join(prefix, SITE, 'pyopenjtalk', 'open_jtalk_dic_utf_8-1.11', 'sys.dic'))).toBe(true)
    for (const gone of ['bin/cmake', 'lib/libz.so.1', `${SITE}/torch`, `${SITE}/funasr`, `${SITE}/pip`]) {
      expect(existsSync(join(prefix, gone)), gone).toBe(false)
    }
    // 锁定文件里有、本机没有的包报出来。
    expect(result.missing).toEqual(['gsv：g2p-en==2.1.0'])
  })

  it('清洗那层只有清洗独有的包，没有 conda 包；各环境都没有盖住基础环境的包', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    stageLocal({ stage, ...input })
    const prefix = join(stage, 'clean', 'python')
    expect(existsSync(join(prefix, SITE, 'funasr', '__init__.py'))).toBe(true)
    expect(existsSync(join(prefix, SITE, 'faster_whisper', '__init__.py'))).toBe(true)
    expect(existsSync(join(prefix, SITE, 'numpy'))).toBe(false)
    expect(existsSync(join(prefix, 'conda-meta'))).toBe(false)
    for (const env of ['gsv', 'clean']) expect(shadowedPackages(join(stage, 'base', 'python'), join(stage, env, 'python'))).toEqual([])
  })

  it('GSV 源码去掉清洗代码和用户自己的东西，底模只留挂载点', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    stageLocal({ stage, ...input })
    const root = join(stage, 'gsv', 'root')
    expect(existsSync(join(root, 'api_v2.py'))).toBe(true)
    expect(existsSync(join(root, 'tools', 'my_utils.py'))).toBe(true)
    for (const gone of ['tools/slicer2.py', 'tools/uvr5', 'tools/asr', 'GPT_weights_v2Pro', 'logs', '.git']) {
      expect(existsSync(join(root, gone)), gone).toBe(false)
    }
    expect(existsSync(join(root, 'GPT_SoVITS', 'pretrained_models', 's1v3.ckpt'))).toBe(false)
    expect(existsSync(join(root, 'GPT_SoVITS', 'pretrained_models'))).toBe(true)
  })

  it('挂载表：基础环境、各环境和模型都只读挂到容器里固定的位置', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    const { mounts } = stageLocal({ stage, ...input })
    expect(mounts).toEqual([
      { host: join(stage, 'base', 'python'), container: CONTAINER_BASE },
      { host: join(stage, 'gsv', 'python'), container: `${CONTAINER_ENVS}/gsv/python` },
      { host: join(stage, 'gsv', 'root'), container: `${CONTAINER_ENVS}/gsv/root` },
      { host: input.pretrained, container: `${CONTAINER_ENVS}/gsv/root/GPT_SoVITS/pretrained_models` },
      { host: join(stage, 'clean', 'python'), container: `${CONTAINER_ENVS}/clean/python` },
      { host: join(stage, 'clean', 'root'), container: `${CONTAINER_ENVS}/clean/root` },
      { host: input.uvr5, container: `${CONTAINER_ENVS}/clean/root/models/uvr5` },
      { host: input.asr, container: `${CONTAINER_ENVS}/clean/root/models/asr` },
    ])
    expect(JSON.parse(readFileSync(join(stage, 'mounts.json'), 'utf8'))).toEqual(mounts)
  })

  it('再做一次会先清掉上次的，不残留', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    stageLocal({ stage, ...input })
    write(join(stage, 'gsv', 'root', 'leftover.txt'))
    write(join(stage, 'base', 'python', 'leftover.txt'))
    stageLocal({ stage, ...input })
    expect(existsSync(join(stage, 'gsv', 'root', 'leftover.txt'))).toBe(false)
    expect(existsSync(join(stage, 'base', 'python', 'leftover.txt'))).toBe(false)
  })

  it('给了 RVC 模型和包目录才做 RVC 环境：独有的包链接过来，专属包离线装进 RVC 那层；装时临时指向宿主上的基础环境，装完改回', () => {
    const input = sources()
    const stage = join(dir, 'stage')
    const models = join(dir, 'rvc-models')
    for (const file of ['hubert_base.pt', 'rmvpe.pt', 'pretrained_v2/f0G40k.pth', 'pretrained_v2/f0D40k.pth']) write(join(models, file))
    const python = join(stage, 'rvc', 'python')
    const calls: Array<{ prefix: string; steps: InstallStep[]; packages: string; noBinary: string[]; home: string }> = []
    const { mounts } = stageLocal({
      stage,
      ...input,
      rvcModels: models,
      rvcPackages: join(dir, 'pkgs'),
      install: (prefix, steps, packages, noBinary) => {
        calls.push({ prefix, steps, packages, noBinary, home: readFileSync(join(prefix, 'pyvenv.cfg'), 'utf8').split('\n')[0]! })
        // 装包时 pip 写下的命令行脚本，开头是宿主上的解释器。
        write(join(prefix, 'bin', 'fairseq-train'), `#!${join(prefix, 'bin', 'python')}\nimport fairseq\n`)
      },
    })
    const root = join(stage, 'rvc', 'root')
    expect(ino(join(python, SITE, 'numpy', '__init__.py'))).toBe(ino(join(input.python, SITE, 'numpy', '__init__.py')))
    expect(existsSync(join(python, SITE, 'funasr', '__init__.py'))).toBe(true)
    expect(existsSync(join(python, 'bin', 'ffmpeg'))).toBe(true)
    expect(existsSync(join(python, SITE, 'torch'))).toBe(false)
    // 先装编译要用的 Cython，再盖住 torch 编 fairseq，最后装其余的；只装 RVC 那层的，基础环境有的不装。
    expect(calls).toHaveLength(1)
    expect(calls[0]!.prefix).toBe(python)
    expect(calls[0]!.home).toBe(`home = ${join(stage, 'base', 'python', 'bin')}`)
    const [tools, fairseq, rest] = calls[0]!.steps
    expect(tools).toEqual({ lines: ['cython==0.29.37'] })
    expect(fairseq).toEqual({ lines: ['fairseq==0.12.2'], hideTorch: true })
    expect(rest!.lines.sort()).toEqual(['faiss-cpu==1.7.3', 'pyworld==0.3.2'])
    // 装完指回容器里的基础环境，pip 新写的脚本也改成容器里的解释器。
    expect(readFileSync(join(python, 'pyvenv.cfg'), 'utf8')).toMatch(`home = ${CONTAINER_BASE}/bin`)
    expect(readlinkSync(join(python, 'bin', 'python'))).toBe(`${CONTAINER_BASE}/bin/python3.10`)
    expect(readFileSync(join(python, 'bin', 'fairseq-train'), 'utf8')).toBe(`#!${CONTAINER_ENVS}/rvc/python/bin/python\nimport fairseq\n`)
    expect(existsSync(join(root, 'vc_infer_pipeline.py'))).toBe(true)
    expect(statSync(join(root, 'assets', 'hubert', 'hubert_base.pt')).size).toBe(0)
    expect(mounts.slice(-5)).toEqual([
      { host: python, container: `${CONTAINER_ENVS}/rvc/python` },
      { host: root, container: `${CONTAINER_ENVS}/rvc/root` },
      { host: join(models, 'hubert_base.pt'), container: `${CONTAINER_ENVS}/rvc/root/assets/hubert/hubert_base.pt` },
      { host: join(models, 'rmvpe.pt'), container: `${CONTAINER_ENVS}/rvc/root/assets/rmvpe/rmvpe.pt` },
      { host: join(models, 'pretrained_v2'), container: `${CONTAINER_ENVS}/rvc/root/pretrained_v2` },
    ])
    // 不给就不做，也不留上次的。
    stageLocal({ stage, ...input })
    expect(existsSync(join(stage, 'rvc'))).toBe(false)
  })

  it('环境自己那层装了基础环境里也有的包：报错，不做出会盖住基础环境的目录', () => {
    const input = sources()
    expect(() =>
      stageLocal({
        stage: join(dir, 'stage'),
        ...input,
        rvcModels: (() => {
          const models = join(dir, 'rvc-models')
          for (const file of ['hubert_base.pt', 'rmvpe.pt', 'pretrained_v2/f0G40k.pth']) write(join(models, file))
          return models
        })(),
        rvcPackages: join(dir, 'pkgs'),
        install: (prefix) => write(join(prefix, SITE, 'torch-2.10.0.dist-info', 'RECORD'), ''),
      }),
    ).toThrow(/rvc 环境自己那层盖住了基础环境的包：torch/)
  })

  it('原来的环境和暂存目录不在同一块磁盘上时报错，不悄悄复制几个 GB', () => {
    const input = sources()
    expect(() => stageLocal({ stage: join(dir, 'stage'), ...input, linkCheck: () => false })).toThrow(/同一块磁盘/)
  })
})

describe('不许盖住基础环境', () => {
  it('pip 包按名字比（- _ . 和大小写不分），conda 包按 conda-meta 里的名字比', () => {
    const base = join(dir, 'base')
    const env = join(dir, 'env')
    dist(base, 'torch', '2.11.0')
    dist(base, 'PyYAML', '6.0')
    condaPackage(base, 'libzlib', '1.3.2', [], {})
    dist(env, 'pyyaml', '5.0', 'yaml')
    dist(env, 'numpy', '1.26.4')
    condaPackage(env, 'libzlib', '1.3.1', [], {})
    condaPackage(env, 'ffmpeg', '8.1', [], {})
    expect(shadowedPackages(base, env)).toEqual(['conda:libzlib', 'pyyaml'])
    expect(readCondaMeta(env).map((item) => item.name).sort()).toEqual(['ffmpeg', 'libzlib'])
  })
})

describe('去掉环境里的包', () => {
  it('按 RECORD 删掉包的文件和 dist-info，别的包不动；名字里的 - 和 _ 不区分', () => {
    const prefix = join(dir, 'env')
    dist(prefix, 'faster_whisper', '1.2.1')
    dist(prefix, 'torch', '2.11.0')
    expect(removeDistributions(prefix, ['faster-whisper'])).toEqual(['faster_whisper-1.2.1'])
    expect(existsSync(join(prefix, SITE, 'faster_whisper'))).toBe(false)
    expect(existsSync(join(prefix, SITE, 'faster_whisper-1.2.1.dist-info'))).toBe(false)
    expect(existsSync(join(prefix, 'bin', 'faster_whisper-cli'))).toBe(false)
    expect(existsSync(join(prefix, SITE, 'torch', '__init__.py'))).toBe(true)
    expect(existsSync(join(prefix, 'bin', 'torch-cli'))).toBe(true)
  })

  it('没装的包跳过', () => {
    const prefix = join(dir, 'env')
    dist(prefix, 'torch', '2.11.0')
    expect(removeDistributions(prefix, ['funasr'])).toEqual([])
  })
})
