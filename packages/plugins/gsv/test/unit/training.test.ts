// 特征提取与训练的编排：按官方界面的做法调 GSV 的脚本，经计算端在 GSV 环境里跑。
// 计算容器程序是真的，GSV 是替身：它按真实脚本的输入输出约定工作，并记下每次运行的参数、环境变量、清单和配置，
// 测试据此核对清单、底模路径、配置内容，以及交给脚本的东西里没有宿主的路径。
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GsvTrainingEntry, ModelVersion } from '@cyrano/shared'
import { ComputeClient } from '@cyrano/plugin-compute/client'
import { GsvManager } from '../../src/manager'
import {
  installFakeGsv,
  processesUnder,
  readFakeCalls,
  startFakeCompute,
  writeFakeModel,
  updateFakeGsvBehaviour,
  waitNoProcessesUnder,
  type FakeCompute,
} from '../../src/testing'

let root: string

// 拉起推理服务时直接装的角色模型。
const startModel = () => writeFakeModel(join(root, 'models'), 'start')
let compute: FakeCompute
let manager: GsvManager
// 每次任务开工前要求备好的模型（计算端 ensureModels 收到的引用）。
let ensured: string[][]

async function setup(gpu: boolean) {
  await manager?.dispose()
  await compute?.close()
  compute = await startFakeCompute(root, { gpu })
  const client = new ComputeClient({ url: compute.url })
  const ensureModels = client.ensureModels.bind(client)
  client.ensureModels = async (refs, options) => {
    ensured.push(refs)
    return ensureModels(refs, options)
  }
  await client.refresh()
  manager = new GsvManager({ compute: () => client as never, idleMs: 60_000, startTimeoutMs: 5000 })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-gsv-train-'))
  ensured = []
  installFakeGsv(root)
  await setup(false)
})

afterEach(async () => {
  await manager.dispose()
  await compute.close()
  await waitNoProcessesUnder(root).finally(() => rm(root, { recursive: true, force: true }))
})

/** 造几段切片和对应的清单条目。 */
function entries(count = 3): GsvTrainingEntry[] {
  mkdirSync(join(root, 'slices'), { recursive: true })
  const list: GsvTrainingEntry[] = []
  for (let index = 1; index <= count; index++) {
    const audio = join(root, 'slices', `${index}.wav`)
    writeFileSync(audio, 'RIFFfake')
    list.push({ audio, text: `第${index}句|带竖线\n换行`, language: index === 2 ? 'zh' : 'ja' })
  }
  return list
}

async function extract(version: ModelVersion = 'v2Pro', count = 3) {
  const expDir = join(root, 'work', 'trainings', '1')
  const list = entries(count)
  const progress: number[] = []
  await manager.extractFeatures({ version, expDir, entries: list, onProgress: (value) => progress.push(value) })
  return { expDir, progress, list }
}

// 交给脚本的参数、环境变量、工作目录、清单和配置里，不能出现宿主的数据目录（实验目录、切片所在的目录）。
function expectNoHostPaths() {
  const text = JSON.stringify(readFakeCalls(root))
  expect(text).not.toContain(join(root, 'work'))
  expect(text).not.toContain(join(root, 'slices'))
}

describe('特征提取', () => {
  it('清单只写一处，四步都读这一份；文本里的竖线和换行被换掉，不破坏清单格式', async () => {
    const { progress } = await extract('v2Pro')
    const calls = readFakeCalls(root)
    expect(calls.map((call) => call.script)).toEqual([
      '1-get-text.py',
      '2-get-hubert-wav32k.py',
      '2-get-sv.py',
      '3-get-semantic.py',
    ])
    const lines = calls[0]!.list!.trim().split('\n')
    expect(lines).toHaveLength(3)
    // 音频是计算容器那一侧的路径，文件名不变。
    expect(lines[0]).toMatch(/\/wavs\/1\.wav\|cyrano\|ja\|第1句 带竖线 换行$/)
    expect(lines[0]!.startsWith(join(root, 'compute', 'work'))).toBe(true)
    expect(lines[1]!.split('|')[2]).toBe('zh')
    const workspace = calls[0]!.env.opt_dir!
    expect(workspace.startsWith(join(root, 'compute', 'work'))).toBe(true)
    for (const call of calls) {
      expect(call.env.inp_text).toBe(`${workspace}/train.list`)
      expect(call.env.opt_dir).toBe(workspace)
      expect(call.env.inp_wav_dir ?? '').toBe('')
      expect(call.env.exp_name).toBe('1')
      // 在“看起来是 GSV 目录”的影子目录里运行：GSV 写的临时文件落在临时工作目录里，GSV 目录本身只读。
      expect(call.cwd).toBe(`${workspace.replace(/\/exp$/, '')}/.source`)
      expect(call.list).toBe(calls[0]!.list)
    }
    expect(progress.at(-1)).toBe(1)
    expectNoHostPaths()
  })

  it('产物取回宿主的实验目录，合并成训练要的两个文件：文本特征，带表头的语义特征', async () => {
    const { expDir } = await extract('v2Pro')
    expect(readFileSync(join(expDir, '2-name2text.txt'), 'utf8').trim().split('\n')).toHaveLength(3)
    const semantic = readFileSync(join(expDir, '6-name2semantic.tsv'), 'utf8').trim().split('\n')
    expect(semantic[0]).toBe('item_name\tsemantic_audio')
    expect(semantic).toHaveLength(4)
    expect(readdirSync(expDir).filter((file) => /-0\.(txt|tsv)$/.test(file))).toEqual([])
    for (const dir of ['4-cnhubert', '5-wav32k', '7-sv_cn']) expect(readdirSync(join(expDir, dir)).length).toBeGreaterThan(0)
    // 计算容器那一侧用完就清。
    expect(readdirSync(join(root, 'compute', 'work'))).toEqual([])
  })

  it('按底模版本选语义提取用的底模和配置', async () => {
    await extract('v2ProPlus')
    const semantic = readFakeCalls(root).find((call) => call.script === '3-get-semantic.py')!
    expect(semantic.env.pretrained_s2G).toBe('GPT_SoVITS/pretrained_models/v2Pro/s2Gv2ProPlus.pth')
    expect(semantic.env.s2config_path).toBe('GPT_SoVITS/configs/s2v2ProPlus.json')
    const sv = readFakeCalls(root).find((call) => call.script === '2-get-sv.py')!
    expect(sv.env.sv_path).toBe('GPT_SoVITS/pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt')
  })

  it('计算容器有显卡用半精度，没有就不用', async () => {
    await extract()
    expect(readFakeCalls(root)[0]!.env.is_half).toBe('False')
    await setup(true)
    await manager.extractFeatures({ version: 'v2Pro', expDir: join(root, 'work', 'trainings', '2'), entries: entries() })
    expect(readFakeCalls(root).at(-1)!.env.is_half).toBe('True')
  })

  it('同一个目录重做：已做完的文本和语义两步跳过', async () => {
    const { expDir, list } = await extract()
    const before = readFakeCalls(root).length
    await manager.extractFeatures({ version: 'v2Pro', expDir, entries: list })
    expect(readFakeCalls(root).slice(before).map((call) => call.script)).toEqual([
      '2-get-hubert-wav32k.py',
      '2-get-sv.py',
    ])
  })

  it('推理服务开着就先停掉，把显存让给训练', async () => {
    await manager.start(startModel())
    expect(manager.status().status).toBe('running')
    await extract()
    expect(manager.status().status).toBe('stopped')
  })

  it('清单为空直接报错，不调脚本', async () => {
    await expect(
      manager.extractFeatures({ version: 'v2Pro', expDir: join(root, 'work', 'x'), entries: [] }),
    ).rejects.toMatchObject({ status: 422 })
    expect(readFakeCalls(root)).toEqual([])
  })

  it('脚本失败：报 GSV 脚本失败，带上输出', async () => {
    updateFakeGsvBehaviour(root, { failScript: '2-get-hubert-wav32k.py' })
    await expect(extract()).rejects.toMatchObject({ code: 'gsv_script_failed', status: 502 })
  })

  it('计算容器里的 GSV 环境不可用：报 409 environment_not_ready，不调脚本', async () => {
    await manager.dispose()
    await compute.close()
    compute = await startFakeCompute(root, { environments: {} })
    const client = new ComputeClient({ url: compute.url })
    manager = new GsvManager({ compute: () => client as never, idleMs: 60_000 })
    await expect(extract()).rejects.toMatchObject({ status: 409, code: 'environment_not_ready' })
    expect(readFakeCalls(root)).toEqual([])
  })
})

describe('任务开工前备好要用的模型', () => {
  it('特征提取要文本、声学、音色模型、中文注音和这个版本的底模，不要别的版本的、也不要语言模型底模', async () => {
    await extract('v2ProPlus')
    expect(ensured).toEqual([
      ['gsv/pretrained#bert', 'gsv/pretrained#hubert', 'gsv/pretrained#sv', 'gsv/pretrained#langdetect', 'gsv/g2pw', 'gsv/pretrained#sovits-v2ProPlus'],
    ])
  })

  it('训练声学模型只要它的版本的底模，训练语言模型只要语言模型底模', async () => {
    const { expDir } = await extract('v2Pro')
    ensured = []
    await manager.trainSovits({ version: 'v2Pro', expDir, name: 'demo', epochs: 2, batchSize: 2 })
    await manager.trainGpt({ version: 'v2Pro', expDir, name: 'demo', epochs: 2, batchSize: 2 })
    expect(ensured).toEqual([['gsv/pretrained#sovits-v2Pro'], ['gsv/pretrained#gpt-base']])
  })
})

describe('训练', () => {
  it('声学模型：配置按官方界面生成，权重取回实验目录，进度来自轮数', async () => {
    await setup(true)
    const { expDir } = await extract('v2ProPlus')
    const progress: number[] = []
    const result = await manager.trainSovits({
      version: 'v2ProPlus',
      expDir,
      name: 't1',
      epochs: 3,
      batchSize: 2,
      onProgress: (value) => progress.push(value),
    })
    expect(result.file).toBe(join(expDir, 'weights', 'sovits', 't1_e3_s21.pth'))
    expect(JSON.parse(readFileSync(result.file, 'utf8'))).toMatchObject({ kind: 'sovits', version: 'v2ProPlus' })
    const call = readFakeCalls(root).find((item) => item.script === 's2_train.py')!
    const config = call.config
    expect(config.train).toMatchObject({
      epochs: 3,
      batch_size: 2,
      pretrained_s2G: 'GPT_SoVITS/pretrained_models/v2Pro/s2Gv2ProPlus.pth',
      pretrained_s2D: 'GPT_SoVITS/pretrained_models/v2Pro/s2Dv2ProPlus.pth',
      gpu_numbers: '0',
      if_save_latest: true,
      save_every_epoch: 3,
      log_interval: 100,
    })
    expect(config.model.version).toBe('v2ProPlus')
    // 实验目录是计算容器那一侧的。
    expect(config.data.exp_dir.startsWith(join(root, 'compute', 'work'))).toBe(true)
    expect(config.data.sampling_rate).toBe(32000)
    expect(config.s2_ckpt_dir).toBe(config.data.exp_dir)
    expect(config.name).toBe('t1')
    expect(progress.at(-1)).toBe(1)
    expect(progress.length).toBeGreaterThanOrEqual(3)
    expectNoHostPaths()
  })

  it('声学模型训到一半被取消，存档取回宿主，再训时从存档接着训', async () => {
    const { expDir } = await extract()
    updateFakeGsvBehaviour(root, { epochMs: 150 })
    const controller = new AbortController()
    const running = manager.trainSovits({
      version: 'v2Pro',
      expDir,
      name: 't1',
      epochs: 6,
      batchSize: 2,
      signal: controller.signal,
      onLine: (line) => {
        if (line.includes('Epoch: 4')) controller.abort()
      },
    })
    await expect(running).rejects.toThrow()
    await waitNoProcessesUnder(join(root, 'compute'))
    expect(readdirSync(join(expDir, 'logs_s2_v2Pro'))).toEqual(expect.arrayContaining(['G_3.pth']))
    updateFakeGsvBehaviour(root, { epochMs: 5 })
    const resumed: string[] = []
    await manager.trainSovits({ version: 'v2Pro', expDir, name: 't1', epochs: 6, batchSize: 2, onLine: (line) => resumed.push(line) })
    expect(resumed.find((line) => line.startsWith('start training from epoch'))).toBe('start training from epoch 4')
    // 中途存下的权重不取回，只留最后一轮的。
    expect(readdirSync(join(expDir, 'weights', 'sovits'))).toEqual(['t1_e6_s42.pth'])
  })

  it('语言模型：配置按模板加上覆盖项生成，权重取回实验目录', async () => {
    await setup(true)
    const { expDir } = await extract()
    const progress: number[] = []
    const result = await manager.trainGpt({
      version: 'v2Pro',
      expDir,
      name: 't1',
      epochs: 4,
      batchSize: 3,
      onProgress: (value) => progress.push(value),
    })
    expect(result.file).toBe(join(expDir, 'weights', 'gpt', 't1-e4.ckpt'))
    expect(JSON.parse(readFileSync(result.file, 'utf8'))).toMatchObject({ kind: 'gpt' })
    const train = readFakeCalls(root).find((item) => item.script === 's1_train.py')!
    expect(train.env.hz).toBe('25hz')
    const config = train.config
    expect(config.train).toMatchObject({ epochs: 4, batch_size: 3, exp_name: 't1', if_dpo: false, seed: 1234 })
    expect(config.pretrained_s1).toBe('GPT_SoVITS/pretrained_models/s1v3.ckpt')
    const workspace = config.output_dir.replace(/\/exp\/logs_s1_v2Pro$/, '')
    expect(workspace.startsWith(join(root, 'compute', 'work'))).toBe(true)
    expect(config.train_semantic_path).toBe(`${workspace}/exp/6-name2semantic.tsv`)
    expect(config.train_phoneme_path).toBe(`${workspace}/exp/2-name2text.txt`)
    expect(progress.at(-1)).toBe(1)
    expectNoHostPaths()
  })

  it('没有显卡：和官方界面一样关掉半精度，批大小减半', async () => {
    const { expDir } = await extract()
    await manager.trainSovits({ version: 'v2Pro', expDir, name: 't1', epochs: 1, batchSize: 4 })
    const call = readFakeCalls(root).find((item) => item.script === 's2_train.py')!
    expect(call.config.train).toMatchObject({ batch_size: 2, fp16_run: false })
  })

  it('训练出的一对权重能被识别出版本', async () => {
    const { expDir } = await extract('v2ProPlus')
    const sovits = await manager.trainSovits({ version: 'v2ProPlus', expDir, name: 't1', epochs: 1, batchSize: 1 })
    const gpt = await manager.trainGpt({ version: 'v2ProPlus', expDir, name: 't1', epochs: 1, batchSize: 1 })
    expect(await manager.identifyWeights({ gptPath: gpt.file, sovitsPath: sovits.file })).toEqual({ version: 'v2ProPlus' })
  })

  it('名字只能是字母、数字、下划线和连字符', async () => {
    const { expDir } = await extract()
    await expect(
      manager.trainSovits({ version: 'v2Pro', expDir, name: '../坏', epochs: 1, batchSize: 1 }),
    ).rejects.toThrow()
  })

  it('没做特征提取就训练：报错', async () => {
    await expect(
      manager.trainGpt({ version: 'v2Pro', expDir: join(root, 'work', 'none'), name: 't', epochs: 1, batchSize: 1 }),
    ).rejects.toMatchObject({ status: 409 })
    expect(processesUnder(join(root, 'compute'))).toEqual([])
  })
})
