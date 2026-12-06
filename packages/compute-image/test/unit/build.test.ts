// 计算容器镜像的构建：对着 docs/dubbing.md 3.4 节和 3.7 节。
// 三份环境共用一份基础环境：基础环境装什么由各环境的锁定文件算出（交集），各环境只装自己独有的包。
// 环境定义是各插件目录下的数据（environment.json、锁定文件、models.lock.json），构建脚本读它们生成构建上下文，
// 模型不下载，从本机已有的目录复制，并按清单里的大小和校验值核对。这里全用小文件造的假数据，真实的大文件见 pnpm compute:context。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkWheels,
  filterPipLock,
  loadBuildInputs,
  makeBuildContext,
  parseCondaLock,
  pipLockLines,
  planBase,
  renderDockerfile,
  splitPipLayers,
  wheelSizes,
  verifyModels,
  withLibraries,
  type BuildInput,
  type ModelLock,
} from '../../src/build'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-build-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
function write(path: string, content: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

// 一个小的模型来源目录和对应的清单。
function fixture() {
  const source = join(dir, 'source')
  write(join(source, 'pre', 'a.bin'), 'AAAA')
  write(join(source, 'pre', 'sub', 'b.bin'), 'BBBBBB')
  write(join(source, 'pre', 'extra.bin'), '不在清单里的文件')
  write(join(source, 'asr', 'm', 'model.pt'), 'MODEL')
  // 随镜像走的小数据：在“Python 环境”里。
  write(join(source, 'nltk_data', 'words.txt'), 'WORDS')
  const sources: ModelLock['sources'] = [{ site: 'modelscope', repo: 'a/b' }, { site: 'huggingface', repo: 'a/b' }]
  const locks: Record<string, ModelLock> = {
    nltk: { download: [{ url: 'https://example.com/nltk.zip', size: 10, sha256: 'x', kind: 'zip' }], files: [{ path: 'words.txt', size: 5, sha256: sha('WORDS') }] },
    pre: {
      title: '底模',
      sources,
      groups: { first: ['a.bin'] },
      files: [
        { path: 'a.bin', size: 4, sha256: sha('AAAA') },
        { path: 'sub/b.bin', size: 6, sha256: sha('BBBBBB') },
      ],
    },
    asr: { sources, files: [{ path: 'm/model.pt', size: 5, sha256: sha('MODEL') }] },
  }
  return { source, locks }
}

// 构建上下文测试使用两份精简环境，不依赖真实 RVC 模型。
// conda：两份都有 python（进基础环境），GSV 另有 ffmpeg 和只在构建时用的 gcc。pip：两份都有 torch（进基础环境）。
const PYTHON = 'https://conda.anaconda.org/conda-forge/linux-64/python-3.10.22-h267e890_0_cpython.conda#abc'
const FFMPEG = 'https://conda.anaconda.org/conda-forge/linux-64/ffmpeg-8.1.2-gpl_h584299d_912.conda#def'
const GCC = 'https://conda.anaconda.org/conda-forge/linux-64/gcc-11.4.0-h602e360_13.conda#123'
function inputs(source: string, locks: Record<string, ModelLock>): BuildInput[] {
  const gsvDir = join(dir, 'plugins', 'gsv')
  const cleanDir = join(dir, 'plugins', 'dataset')
  write(join(gsvDir, 'locks', 'conda.txt'), `@EXPLICIT\n${PYTHON}\n${FFMPEG}\n${GCC}\n`)
  write(join(gsvDir, 'locks', 'pip.txt'), '# 注释\ntorch==2.11.0+cu128\nFunASR==1.4.28\nfaster_whisper==1.2.1\nnumpy==1.26.4\nopencc==1.1.9\n')
  write(join(cleanDir, 'locks', 'conda.txt'), `@EXPLICIT\n${PYTHON}\n`)
  write(join(cleanDir, 'locks', 'pip.txt'), 'torch==2.11.0+cu128\nfunasr==1.4.28\n')
  const gsvSource = join(dir, 'gsv-src')
  write(join(gsvSource, 'api_v2.py'), '# gsv')
  write(join(gsvSource, 'tools', 'uvr5', 'x.py'), '# 清洗用的，不该进 GSV')
  write(join(gsvSource, '.git', 'HEAD'), 'x')
  // 源码目录里放着模型的位置（本机上它们和源码在一起），源码里不能带，模型走自己的清单。
  write(join(gsvSource, 'GPT_SoVITS', 'pretrained_models', 'big.bin'), 'MODEL-IN-SOURCE')
  return [
    {
      dir: gsvDir,
      definition: {
        name: 'gsv',
        title: 'GSV 环境',
        description: '',
        source: { repo: 'r', commit: 'c', exclude: ['.git', 'tools/uvr5'] },
        python: { version: '3.10', exclude: ['funasr', 'faster-whisper'] },
        build: { conda: 'locks/conda.txt', pip: 'locks/pip.txt', noBinary: ['opencc'], buildRequires: ['numpy', 'torch', 'cython==3.3.2'], condaTools: ['gcc'], torchIndex: 'https://download.pytorch.org/whl/cu128' },
        models: [
          { name: 'pre', path: 'GPT_SoVITS/pretrained_models', local: 'pre', modelsFrom: 'source' },
          { name: 'nltk', path: 'nltk_data', local: 'nltk_data', into: 'python', modelsFrom: 'python' },
        ],
        pythonPath: [''],
        vars: {},
        requires: ['api_v2.py'],
        check: { modules: [], forbiddenPaths: [], forbiddenFiles: [], forbiddenModules: [] },
      },
      locks: { pre: locks.pre!, nltk: locks.nltk! },
      sourceDir: gsvSource,
    },
    {
      dir: cleanDir,
      definition: {
        name: 'clean',
        title: '清洗环境',
        description: '',
        python: { version: '3.10', exclude: [] },
        build: { conda: 'locks/conda.txt', pip: 'locks/pip.txt', noBinary: [], buildRequires: [], torchIndex: 'https://download.pytorch.org/whl/cu128' },
        models: [{ name: 'asr', path: 'models/asr', local: 'asr', modelsFrom: 'source' }],
        pythonPath: [],
        vars: { CYRANO_MODELS: '{root}/models' },
        requires: [],
        check: { modules: [], forbiddenPaths: [], forbiddenFiles: [], forbiddenModules: [] },
      },
      locks: { asr: locks.asr! },
    },
  ]
}
const roots = (source: string) => ({ source, python: source })

describe('模型文件清单的核对', () => {
  it('各插件各自提供清洗、GSV、RVC 三份环境定义', () => {
    expect(loadBuildInputs().map(({ definition }) => definition.name).sort()).toEqual(['clean', 'gsv', 'rvc'])
  })

  it('文件都在、大小和校验值都对：通过', async () => {
    const { source, locks } = fixture()
    const report = await verifyModels(locks.pre!, join(source, 'pre'))
    expect(report).toEqual({ ok: true, problems: [], checked: 2, bytes: 10 })
  })

  it('缺文件、大小不对、校验值不对，分别指出来；清单外多出来的文件不管', async () => {
    const { source, locks } = fixture()
    const bad: ModelLock = {
      download: [],
      files: [
        { path: 'a.bin', size: 4, sha256: sha('AAAA') },
        { path: 'sub/b.bin', size: 99, sha256: sha('BBBBBB') },
        { path: 'missing.bin', size: 1, sha256: sha('x') },
        { path: 'extra.bin', size: Buffer.byteLength('不在清单里的文件'), sha256: sha('别的内容') },
      ],
    }
    const report = await verifyModels(bad, join(source, 'pre'))
    expect(report.ok).toBe(false)
    expect(report.problems).toHaveLength(3)
    expect(report.problems.join('\n')).toMatch(/sub\/b\.bin.*大小/)
    expect(report.problems.join('\n')).toMatch(/missing\.bin.*不存在/)
    expect(report.problems.join('\n')).toMatch(/extra\.bin.*校验值/)
    expect(locks.pre!.files).toHaveLength(2)
  })

  it('只看大小的快速模式不读文件内容', async () => {
    const { source } = fixture()
    const wrongHash: ModelLock = { download: [], files: [{ path: 'a.bin', size: 4, sha256: 'wrong' }] }
    expect((await verifyModels(wrongHash, join(source, 'pre'), { deep: false })).ok).toBe(true)
    expect((await verifyModels(wrongHash, join(source, 'pre'))).ok).toBe(false)
  })
})

describe('依赖锁定文件', () => {
  it('去掉环境定义里排除的包（包名大小写、横线下划线不分），注释和空行保留不影响', () => {
    const text = '# 注释\ntorch==2.11.0+cu128\nFunASR==1.4.28\nfaster_whisper==1.2.1\nnumpy==1.26.4\n'
    expect(filterPipLock(text, ['funasr', 'faster-whisper'])).toEqual(['torch==2.11.0+cu128', 'numpy==1.26.4'])
  })

  it('RVC 环境合并独立依赖锁，且不带入被禁止的界面和音高包', () => {
    const rvc = loadBuildInputs().find((item) => item.definition.name === 'rvc')!
    const lines = pipLockLines(rvc!)
    expect(lines).toContain('torch==2.11.0+cu128')
    expect(lines).toContain('fairseq==0.12.2')
    expect(lines).toContain('faiss-cpu==1.7.3')
    expect(lines).toContain('pyworld==0.3.2')
    expect(lines.some((line) => /^(gradio|praat-parselmouth|freesimplegui|pysimplegui)==/i.test(line))).toBe(false)
  })
})

describe('构建上下文', () => {
  it('写出 Dockerfile、环境清单、基础环境和两份环境各自那层的锁定文件；GSV 的已去掉排除的包', async () => {
    const { source, locks } = fixture()
    const out = join(dir, 'context')
    const result = await makeBuildContext({ inputs: inputs(source, locks), roots: roots(source), out, agentFile: write0('agent.mjs'), micromamba: write0('micromamba'), caBundle: write0('ca.crt') })
    expect(result.problems).toEqual([])
    expect(existsSync(join(out, 'Dockerfile'))).toBe(true)
    expect(existsSync(join(out, 'agent.mjs'))).toBe(true)
    expect(existsSync(join(out, 'micromamba'))).toBe(true)
    expect(existsSync(join(out, 'layer_check.py'))).toBe(true)
    const manifest = JSON.parse(readFileSync(join(out, 'environments.json'), 'utf8'))
    expect(manifest.environments.gsv.python).toBe('/opt/cyrano/envs/gsv/python/bin/python')
    expect(manifest.environments.clean.vars).toEqual({ CYRANO_MODELS: '/opt/cyrano/envs/clean/root/models' })
    // 按需下载的模型连同来源、分组、文件清单写进环境清单；随镜像走的小数据不写。
    expect(manifest.environments.gsv.models.pre).toMatchObject({ title: '底模', path: 'GPT_SoVITS/pretrained_models', groups: { first: ['a.bin'] } })
    expect(manifest.environments.gsv.models.pre.sources).toHaveLength(2)
    expect(manifest.environments.gsv.models.pre.files).toEqual([
      { path: 'a.bin', size: 4, sha256: sha('AAAA') },
      { path: 'sub/b.bin', size: 6, sha256: sha('BBBBBB') },
    ])
    expect(manifest.environments.gsv.models.nltk).toBeUndefined()
    expect(manifest.environments.clean.models.asr.files).toHaveLength(1)
    // GSV 那层留有 ffmpeg，要能找到它自己那层和基础环境的库。
    expect(manifest.environments.gsv.vars.LD_LIBRARY_PATH).toBe('/opt/cyrano/envs/gsv/python/lib:/opt/cyrano/envs/base/python/lib')
    const read = (...path: string[]) => readFileSync(join(out, 'envs', ...path), 'utf8')
    expect(read('base', 'pip.1.lock')).toBe('torch==2.11.0+cu128\n')
    expect(read('base', 'conda.lock')).toMatch(new RegExp(`@EXPLICIT\n${PYTHON.replace(/[.#+]/g, '\\$&')}\n$`))
    expect(read('gsv', 'pip.lock')).toBe('numpy==1.26.4\nopencc==1.1.9\n')
    expect(read('gsv', 'conda.lock')).toContain(`${FFMPEG}\n${GCC}\n`)
    expect(read('gsv', 'conda.lock')).not.toContain('python-3.10')
    expect(read('clean', 'pip.lock')).toBe('funasr==1.4.28\n')
    // 清洗环境没有自己的 conda 包。
    expect(existsSync(join(out, 'envs', 'clean', 'conda.lock'))).toBe(false)
  })

  it('源码包要先装好的构建依赖单独成一份：锁定文件里有的用锁定的版本，没有的用定义里写死的版本，基础环境里已有的不列', async () => {
    const { source, locks } = fixture()
    const out = join(dir, 'context')
    await makeBuildContext({ inputs: inputs(source, locks), roots: roots(source), out, agentFile: write0('agent.mjs'), micromamba: write0('micromamba'), caBundle: write0('ca.crt') })
    // torch 在基础环境里，不再列。
    expect(readFileSync(join(out, 'envs', 'gsv', 'pip.first'), 'utf8')).toBe('numpy==1.26.4\ncython==3.3.2\n')
    // 没有构建依赖的环境就没有这份文件。
    expect(existsSync(join(out, 'envs', 'clean', 'pip.first'))).toBe(false)
  })

  it('GSV 源码按定义去掉清洗用的代码和 .git；模型不进构建上下文，随镜像走的小数据只复制清单里的文件（硬链接，不占双份空间）', async () => {
    const { source, locks } = fixture()
    const out = join(dir, 'context')
    await makeBuildContext({ inputs: inputs(source, locks), roots: roots(source), out, agentFile: write0('agent.mjs'), micromamba: write0('micromamba'), caBundle: write0('ca.crt') })
    expect(existsSync(join(out, 'src', 'gsv', 'api_v2.py'))).toBe(true)
    expect(existsSync(join(out, 'src', 'gsv', 'tools', 'uvr5'))).toBe(false)
    expect(existsSync(join(out, 'src', 'gsv', '.git'))).toBe(false)
    // 模型的位置不从源码里带，也不单独复制：它们按需下载。
    expect(existsSync(join(out, 'src', 'gsv', 'GPT_SoVITS', 'pretrained_models'))).toBe(false)
    expect(existsSync(join(out, 'models', 'gsv', 'pre'))).toBe(false)
    expect(existsSync(join(out, 'models', 'clean'))).toBe(false)
    expect(readFileSync(join(out, 'models', 'gsv', 'nltk', 'words.txt'), 'utf8')).toBe('WORDS')
    expect(statSync(join(out, 'models', 'gsv', 'nltk', 'words.txt')).ino).toBe(statSync(join(source, 'nltk_data', 'words.txt')).ino)
  })

  it('随镜像走的小数据核对没通过：报出问题，不生成上下文', async () => {
    const { source, locks } = fixture()
    locks.nltk!.files[0]!.sha256 = 'wrong'
    const out = join(dir, 'context')
    const result = await makeBuildContext({ inputs: inputs(source, locks), roots: roots(source), out, agentFile: write0('agent.mjs'), micromamba: write0('micromamba'), caBundle: write0('ca.crt') })
    expect(result.problems.join('\n')).toMatch(/gsv.*nltk.*words\.txt.*校验值/s)
    expect(existsSync(join(out, 'Dockerfile'))).toBe(false)
  })

  it('按需下载的模型没有来源就不能进镜像：报出问题', async () => {
    const { source, locks } = fixture()
    delete locks.asr!.sources
    const out = join(dir, 'context')
    const result = await makeBuildContext({ inputs: inputs(source, locks), roots: roots(source), out, agentFile: write0('agent.mjs'), micromamba: write0('micromamba'), caBundle: write0('ca.crt') })
    expect(result.problems.join('\n')).toMatch(/clean\/asr.*来源/)
    expect(existsSync(join(out, 'Dockerfile'))).toBe(false)
  })

  it('真实的环境定义能读出来：三份环境、锁定文件和模型清单都在', () => {
    const real = loadBuildInputs()
    expect(real.map((item) => item.definition.name)).toEqual(['gsv', 'clean', 'rvc'])
    for (const item of real) {
      expect(existsSync(join(item.dir, item.definition.build.conda))).toBe(true)
      expect(existsSync(join(item.dir, item.definition.build.pip))).toBe(true)
      for (const model of item.definition.models) expect(item.locks[model.name]?.files.length, `${item.definition.name}/${model.name}`).toBeGreaterThan(0)
    }
  })

  function write0(name: string) {
    const path = join(dir, 'inputs', name)
    write(path, `# ${name}`)
    return path
  }
})

describe('清洗环境的依赖锁定', () => {
  const [gsv, clean] = loadBuildInputs()
  const read = (input: BuildInput) => filterPipLock(readFileSync(join(input.dir, input.definition.build.pip), 'utf8'), [])
  const versions = (lines: string[]) => new Map(lines.map((line) => [normalizeForTest(line.split('==')[0]!), line.split('==')[1]!]))
  const normalizeForTest = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '_')

  it('从 GSV 的锁定文件里挑出来的：每个包的版本都和 GSV 的一致', () => {
    const gsvVersions = versions(read(gsv!))
    for (const [name, version] of versions(read(clean!))) {
      expect(gsvVersions.get(name), `${name} 不在 GSV 的锁定文件里`).toBe(version)
    }
  })

  it('清洗要用的顶层包都在，GSV 专用的依赖都不在', () => {
    const have = versions(read(clean!))
    for (const name of ['torch', 'torchaudio', 'librosa', 'soundfile', 'scipy', 'numpy', 'einops', 'rotary_embedding_torch', 'pyyaml', 'tqdm', 'funasr', 'faster_whisper']) {
      expect(have.has(name), name).toBe(true)
    }
    for (const name of ['pytorch_lightning', 'peft', 'pyopenjtalk', 'g2p_en', 'opencc', 'gradio', 'fastapi', 'uvicorn', 'cn2an', 'pypinyin']) {
      expect(have.has(name), `${name} 是 GSV 专用的`).toBe(false)
    }
  })

  it('GSV 环境里没有清洗专用的包（funasr、faster-whisper、ctranslate2 在构建时排除）', () => {
    const left = filterPipLock(readFileSync(join(gsv!.dir, gsv!.definition.build.pip), 'utf8'), gsv!.definition.python.exclude)
    const names = new Set(versions(left).keys())
    for (const name of ['funasr', 'faster_whisper', 'ctranslate2']) expect(names.has(name), name).toBe(false)
  })

  it('只有 CUDA 12.8 这一种 PyTorch，两份环境的 torch 版本一样', () => {
    const torch = (input: BuildInput) => versions(read(input)).get('torch')
    expect(torch(gsv!)).toMatch(/\+cu128$/)
    expect(torch(clean!)).toBe(torch(gsv!))
  })
})

describe('基础环境', () => {
  it('conda 锁定文件按文件名拆出名字、版本和构建号：名字里可以有横线，版本里可以有 !', () => {
    const text = '# 注释\n@EXPLICIT\nhttps://conda.anaconda.org/conda-forge/linux-64/ld_impl_linux-64-2.46.1-default_hbd61a6d_103.conda#a\nhttps://conda.anaconda.org/conda-forge/linux-64/x264-1!164.3095-pl5321h63c0a64_3.conda#b\nhttps://conda.anaconda.org/conda-forge/noarch/fonts-conda-ecosystem-1-0.tar.bz2#c\n'
    expect(parseCondaLock(text).map(({ name, version, build }) => [name, version, build])).toEqual([
      ['ld_impl_linux-64', '2.46.1', 'default_hbd61a6d_103'],
      ['x264', '1!164.3095', 'pl5321h63c0a64_3'],
      ['fonts-conda-ecosystem', '1', '0'],
    ])
  })

  it('三份环境都有、版本一致的进基础环境，其余留在各自那层；排除的包先去掉再算', () => {
    const { source, locks } = fixture()
    const plan = planBase(inputs(source, locks))
    expect(plan.conda).toEqual([PYTHON])
    expect(plan.pip).toEqual(['torch==2.11.0+cu128'])
    expect(plan.layers.gsv).toEqual({ conda: [FFMPEG, GCC], pip: ['numpy==1.26.4', 'opencc==1.1.9'], tools: ['gcc'] })
    expect(plan.layers.clean).toEqual({ conda: [], pip: ['funasr==1.4.28'], tools: [] })
    expect(withLibraries(plan)).toEqual(['gsv'])
  })

  it('都有却版本不一致：报错，列出每份环境各是什么版本', () => {
    const { source, locks } = fixture()
    const items = inputs(source, locks)
    write(join(items[1]!.dir, 'locks', 'pip.txt'), 'torch==2.10.0+cu128\nfunasr==1.4.28\n')
    write(join(items[1]!.dir, 'locks', 'conda.txt'), `@EXPLICIT\n${PYTHON.replace('h267e890_0_cpython', 'h0_cpython')}\n`)
    expect(() => planBase(items)).toThrow(/pip 包 torch：gsv 是 2\.11\.0\+cu128，clean 是 2\.10\.0\+cu128/)
    expect(() => planBase(items)).toThrow(/conda 包 python：gsv 是 3\.10\.22-h267e890_0_cpython，clean 是 3\.10\.22-h0_cpython/)
  })

  it('构建工具不在环境自己那层、要编译的包落进基础环境：都报错', () => {
    const { source, locks } = fixture()
    const items = inputs(source, locks)
    items[0]!.definition.build.condaTools = ['gcc', 'python']
    expect(() => planBase(items)).toThrow(/gsv 的构建工具不在它自己那层的 conda 包里：python/)
    items[0]!.definition.build.condaTools = ['gcc']
    items[0]!.definition.build.noBinary = ['torch']
    expect(() => planBase(items)).toThrow(/gsv 要从源码编译的包落在了基础环境里：torch/)
  })

  describe('真实的三份环境', () => {
    const real = loadBuildInputs()
    const plan = planBase(real)
    const names = (lines: string[]) => new Set(lines.map((line) => line.split('==')[0]!.toLowerCase().replace(/[-_.]+/g, '_')))

    it('PyTorch、CUDA 运行库、triton、onnxruntime 和 Python 只在基础环境里装一份', () => {
      const base = names(plan.pip)
      for (const name of ['torch', 'torchaudio', 'triton', 'onnxruntime_gpu', 'nvidia_cudnn_cu12', 'nvidia_cublas_cu12']) expect(base.has(name), name).toBe(true)
      expect(parseCondaLock(plan.conda.join('\n')).map((item) => item.name)).toContain('python')
      for (const [env, layer] of Object.entries(plan.layers)) {
        const own = names(layer.pip)
        for (const name of base) expect(own.has(name), `${env} 那层又装了 ${name}`).toBe(false)
      }
    })

    it('基础环境只放三份都允许有的：任何一份排除或禁止的包都不在里面', () => {
      const base = names(plan.pip)
      for (const { definition } of real) {
        for (const name of [...definition.python.exclude, ...definition.check.forbiddenModules]) {
          expect(base.has(name.toLowerCase().replace(/[-_.]+/g, '_')), `${definition.name} 不许有 ${name}`).toBe(false)
        }
      }
    })

    it('GSV 和 RVC 那层有 ffmpeg，编译器只在构建时用；清洗那层没有 conda 包', () => {
      const conda = (env: string) => parseCondaLock(plan.layers[env]!.conda.join('\n')).map((item) => item.name)
      expect(conda('gsv')).toContain('ffmpeg')
      expect(conda('rvc')).toContain('ffmpeg')
      expect(conda('clean')).toEqual([])
      for (const env of ['gsv', 'rvc']) expect(plan.layers[env]!.tools).toEqual(expect.arrayContaining(['gcc', 'gxx', 'sysroot_linux-64', 'cmake']))
      expect(withLibraries(plan).sort()).toEqual(['gsv', 'rvc'])
    })

    it('清洗环境的 conda 锁定文件是 GSV 的一部分：每个包的版本和构建号都和 GSV 的一样', () => {
      const [gsv, clean] = real
      const read = (input: BuildInput) => parseCondaLock(readFileSync(join(input.dir, input.definition.build.conda), 'utf8'))
      const gsvLines = new Set(read(gsv!).map((item) => item.line))
      for (const item of read(clean!)) expect(gsvLines.has(item.line), item.name).toBe(true)
    })
  })
})

describe('Dockerfile', () => {
  const real = loadBuildInputs()
  const text = renderDockerfile(
    real.map((item) => item.definition),
    planBase(real),
  )
  const lines = text.replace(/\\\n\s*/g, ' ').split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))

  it('本机已有的基础镜像：ubuntu:24.04 和 node:24-slim，不用 CUDA 开发镜像', () => {
    // 前面阶段的名字（FROM conda AS env-gsv 里的 conda）不算外来的基础镜像。
    const stages = new Set(lines.flatMap((line) => /^FROM .* AS (\S+)$/.exec(line)?.[1] ?? []))
    const bases = lines.filter((line) => /^FROM /.test(line)).map((line) => line.split(' ')[1]!).filter((base) => !stages.has(base))
    expect(new Set(bases)).toEqual(new Set(['ubuntu:24.04', 'node:24-slim']))
    expect(text).not.toMatch(/nvidia\/cuda/)
  })

  it('基础环境和有自己 conda 包的环境用 micromamba 按锁定文件装，再按锁定文件装 pip 包：只从本地轮子目录取，不联网找新版本', () => {
    // 基础环境、GSV、RVC 各一次；清洗环境没有自己的 conda 包。
    expect(lines.filter((line) => /micromamba create .*--file/.test(line)).map((line) => /-p (\S+)/.exec(line)![1])).toEqual([
      '/opt/cyrano/envs/base/python',
      '/opt/cyrano/envs/gsv/python',
      '/opt/cyrano/envs/rvc/python',
    ])
    const installs = lines.filter((line) => /pip install/.test(line))
    expect(installs.length).toBeGreaterThanOrEqual(2)
    for (const line of installs) {
      expect(line).toMatch(/--no-index/)
      expect(line).toMatch(/--find-links/)
      expect(line).toMatch(/--no-deps/)
      // 装锁定文件的那一步里有源码包，在环境里编译，构建依赖也不联网取。
      if (/pip\.lock/.test(line)) expect(line).toMatch(/--no-build-isolation/)
    }
  })

  it('有源码包的环境先装构建依赖，装完把锁定文件里没有的那几个卸掉；没有构建依赖的环境不做这两步', () => {
    const first = lines.filter((line) => /pip\.first/.test(line) && /pip install/.test(line))
    expect(first).toHaveLength(2)
    expect(first[0]).toMatch(/--no-index/)
    // RVC 的构建依赖都在锁定文件里（Cython、torch 本来就要装），只有 GSV 要卸。
    expect(lines.filter((line) => /pip uninstall -y/.test(line))).toHaveLength(1)
    expect(text).toMatch(/pip uninstall -y cython/)
  })

  it('有编译工具的环境装 pip 包时看得到分进基础环境的库和链接器', () => {
    const run = (env: string) => lines.find((line) => line.includes(`-m venv --system-site-packages --without-pip /opt/cyrano/envs/${env}/python`))!
    for (const env of ['gsv', 'rvc']) {
      const installs = run(env).split(' && ').filter((step) => /pip install/.test(step))
      expect(installs.length).toBeGreaterThan(0)
      for (const step of installs) {
        expect(step).toContain(`LD_LIBRARY_PATH=/opt/cyrano/envs/${env}/python/lib:/opt/cyrano/envs/base/python/lib `)
        expect(step).toContain('COMPILER_PATH=/opt/cyrano/envs/base/python/x86_64-conda-linux-gnu/bin ')
      }
    }
    expect(run('clean')).not.toMatch(/LD_LIBRARY_PATH|COMPILER_PATH/)
  })

  it('RVC 的 fairseq 编译时看不到 torch：单独一步，PYTHONPATH 指向假 torch，在装锁定文件之前', () => {
    const line = lines.find((item) => /PYTHONPATH=\/tmp\/notorch .*pip install .*pip\.notorch/.test(item))!
    expect(line).toMatch(/\/tmp\/rvc\/pip\.notorch/)
    expect(line.indexOf('/tmp/rvc/pip.notorch')).toBeLessThan(line.indexOf('/tmp/rvc/pip.lock'))
  })

  it('按变动从少到多分层：基础环境、三份环境、源码、随镜像走的小数据，最后是接收计算任务的程序', () => {
    const at = (pattern: RegExp) => lines.findIndex((line) => pattern.test(line))
    const order = [
      at(/micromamba create -y -p \/opt\/cyrano\/envs\/base\/python/),
      at(/-m venv .* \/opt\/cyrano\/envs\/gsv\/python/),
      at(/-m venv .* \/opt\/cyrano\/envs\/clean\/python/),
      at(/-m venv .* \/opt\/cyrano\/envs\/rvc\/python/),
      at(/^COPY src\//),
      at(/^COPY models\//),
      at(/^COPY agent\.mjs/),
    ]
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('每份环境是看得到基础环境的虚拟环境，自己那层装完就核对没有盖住基础环境的包', () => {
    for (const env of ['gsv', 'clean', 'rvc']) {
      const line = lines.find((item) => item.includes(`-m venv --system-site-packages --without-pip /opt/cyrano/envs/${env}/python`))!
      expect(line, env).toMatch(/^RUN \/opt\/cyrano\/envs\/base\/python\/bin\/python -m venv|micromamba create/)
      expect(line).toContain(`/opt/cyrano/envs/${env}/python/bin/python /tmp/layer_check.py`)
    }
  })

  it('编译器和构建依赖在同一层里装、用、删：GSV 和 RVC 的那一层里先建 conda 包、编译，再删掉编译器', () => {
    for (const env of ['gsv', 'rvc']) {
      const line = lines.find((item) => item.includes(`micromamba create -y -p /opt/cyrano/envs/${env}/python`))!
      const create = line.indexOf('micromamba create')
      const install = line.indexOf(`/tmp/${env}/pip.lock`)
      const remove = line.indexOf(`micromamba remove -y --force -p /opt/cyrano/envs/${env}/python gcc gxx`)
      expect(create, env).toBeGreaterThanOrEqual(0)
      expect(install, env).toBeGreaterThan(create)
      expect(remove, env).toBeGreaterThan(install)
    }
    // GSV 只为编译装的 Cython 等也在这一层卸掉。
    expect(lines.find((item) => item.includes('pip uninstall -y cython'))).toContain('micromamba create -y -p /opt/cyrano/envs/gsv/python')
  })

  it('只有 CUDA 12.8 这一种 PyTorch；GSV 环境里要从源码编译的包单独声明', () => {
    expect(text).not.toMatch(/cu1(1|2[0-79])|cu124/)
    expect(text).toMatch(/--no-binary opencc/)
  })

  it('模型不进镜像：没有复制底模、分离模型、识别模型、RVC 模型的层，镜像里也不下载模型', () => {
    const copied = lines.filter((line) => /^COPY models\//.test(line))
    for (const model of ['pretrained', 'g2pw', 'uvr5', 'asr', 'hubert', 'rmvpe', 'pretrained_v2']) {
      expect(copied.some((line) => line.startsWith(`COPY models/`) && line.split(' ')[1]!.endsWith(`/${model}`)), model).toBe(false)
    }
    expect(text).not.toMatch(/pretrained_models|uvr5|faster-whisper|hubert_base|rmvpe\.pt/)
    expect(text).not.toMatch(/huggingface|modelscope\.cn|hf-mirror|wget/)
  })

  it('镜像里带 curl：容器里试网络、照着 README 排错时用得上；换软件源用构建参数 APT_MIRROR', () => {
    expect(lines.some((line) => /apt-get install .*\bcurl\b/.test(line))).toBe(true)
    expect(text).toMatch(/ARG APT_MIRROR=/)
    expect(text).toContain('/etc/apt/sources.list.d/ubuntu.sources')
  })

  it('只有装在 Python 环境目录里的小数据（NLTK 数据、日语词典）随镜像走', () => {
    expect(lines.filter((line) => /^COPY models\//.test(line))).toEqual([
      'COPY models/gsv/nltk_data /opt/cyrano/envs/gsv/python/nltk_data',
      'COPY models/gsv/open_jtalk /opt/cyrano/envs/gsv/python/lib/python3.10/site-packages/pyopenjtalk/open_jtalk_dic_utf_8-1.11',
    ])
  })

  it('接收计算任务的程序和环境清单在最后一层，不挂用户数据', () => {
    expect(lines.filter((line) => /^COPY agent\.mjs environments\.json /.test(line))).toHaveLength(1)
    expect(text).not.toMatch(/VOLUME \["?\/data/)
    expect(lines[lines.length - 1]).toBe('CMD ["node", "/opt/cyrano/agent.mjs"]')
  })
})

describe('本地轮子目录', () => {
  it('锁定文件里的每个包都要有对应的轮子：缺的列出来', () => {
    const wheels = ['torch-2.11.0+cu128-cp310-cp310-manylinux_2_28_x86_64.whl', 'numpy-1.26.4-cp310-cp310-manylinux_2_17_x86_64.manylinux2014_x86_64.whl', 'PyYAML-6.0.4-cp310-cp310-manylinux.whl', 'opencc-1.1.9.tar.gz']
    const lock = ['torch==2.11.0+cu128', 'numpy==1.26.4', 'pyyaml==6.0.4', 'opencc==1.1.9', 'scipy==1.15.3', 'torch-complex==0.4.4']
    expect(checkWheels(lock, wheels)).toEqual(['scipy==1.15.3', 'torch-complex==0.4.4'])
    expect(checkWheels(lock.slice(0, 4), wheels)).toEqual([])
  })

  it('按文件名认出每个包的轮子大小', () => {
    writeFileSync(join(dir, 'torch-2.11.0+cu128-cp310-cp310-manylinux_2_28_x86_64.whl'), 'x'.repeat(5))
    writeFileSync(join(dir, 'opencc-1.1.9.tar.gz'), 'x'.repeat(3))
    expect(wheelSizes(dir)).toEqual(new Map([['torch==2.11.0+cu128', 5], ['opencc==1.1.9', 3]]))
  })
})

describe('基础环境的 pip 包分层', () => {
  const sizes: Record<string, number> = { a: 8, b: 6, c: 4, d: 3, e: 1, f: 0 }
  const lines = Object.keys(sizes).map((name) => `${name}==1`)
  const sizeOf = (line: string) => sizes[line.split('==')[0]!]!

  it('每层不超过上限：大的先放，放进第一个装得下的层；层里按锁定文件原来的顺序', () => {
    const groups = splitPipLayers(lines, sizeOf, 10)
    expect(groups).toEqual([['a==1', 'e==1', 'f==1'], ['b==1', 'c==1'], ['d==1']])
    for (const group of groups) expect(group.reduce((sum, line) => sum + sizeOf(line), 0)).toBeLessThanOrEqual(10)
  })

  it('比上限还大的包自成一层；每个包只出现一次', () => {
    const groups = splitPipLayers(lines, sizeOf, 5)
    expect(groups[0]).toEqual(['a==1'])
    expect(groups.flat().sort()).toEqual([...lines].sort())
  })

  it('Dockerfile 里每组一层，按序号装', () => {
    const real = loadBuildInputs()
    const text = renderDockerfile(real.map((item) => item.definition), planBase(real), 3)
    const installs = text.split('\n').filter((line) => line.includes('/tmp/base/pip.'))
    expect(installs.map((line) => /pip\.(\d+)\.lock/.exec(line)?.[1])).toEqual(['1', '2', '3'])
    expect(installs.every((line) => line.startsWith('RUN ') && line.includes('--no-index'))).toBe(true)
  })
})
