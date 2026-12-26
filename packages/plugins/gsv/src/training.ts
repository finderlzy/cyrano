// 特征提取与训练的编排，照官方界面（webui.py 的 open1abc、open1Ba、open1Bb）的做法调 GSV 的脚本。
// GSV 的推理服务没有训练接口，所以只能这样自己编排。脚本名、环境变量、配置模板、底模位置都在这里。
//
// 脚本经计算端在 GSV 环境里跑：每一步开一个临时工作目录，把要用的文件传过去，跑完把产物取回宿主的实验目录。
// 宿主的实验目录是唯一的存放处：清单、特征、续训存档、权重都在这里，重做时从这里接着做。
// 那一侧的路径一律写成占位符，由计算容器换成它自己的目录，交给脚本的参数里没有宿主的路径。
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  computePlaceholders,
  ErrorCodes,
  type ComputeRunResult,
  type ComputeService,
  type ComputeWorkspace,
  type GsvFeatureInput,
  type GsvTrainInput,
  type GsvTrainResult,
  type GsvTrainingRun,
  type ModelVersion,
} from '@cyrano/shared'
import { AppError, pluginAsset } from '@cyrano/server-util'

const configScript = pluginAsset('gsv', 'scripts/make_config.py')

// 以下路径都相对 GSV 目录，脚本在 GSV 目录里运行。
const PRETRAINED = 'GPT_SoVITS/pretrained_models'
const BERT_DIR = `${PRETRAINED}/chinese-roberta-wwm-ext-large`
const HUBERT_DIR = `${PRETRAINED}/chinese-hubert-base`
const SV_PATH = `${PRETRAINED}/sv/pretrained_eres2netv2w24s4ep4.ckpt`
const GPT_PRETRAINED = `${PRETRAINED}/s1v3.ckpt`
const S1_TEMPLATE = 'GPT_SoVITS/configs/s1longer-v2.yaml'

const sovitsPretrained = (version: ModelVersion) => ({
  g: `${PRETRAINED}/v2Pro/s2G${version}.pth`,
  d: `${PRETRAINED}/v2Pro/s2D${version}.pth`,
})
const s2Template = (version: ModelVersion) => `GPT_SoVITS/configs/s2${version}.json`

// 各步要下载的模型（按用途分组，见 gsv 的 models.lock.json）：训练的底模只在训练时要，v2Pro 和 v2ProPlus 各要自己那两个。
const featureModels = (version: ModelVersion) => [
  'gsv/pretrained#bert',
  'gsv/pretrained#hubert',
  'gsv/pretrained#sv',
  'gsv/pretrained#langdetect',
  'gsv/g2pw',
  `gsv/pretrained#sovits-${version}`,
]

const SCRIPTS = {
  text: 'GPT_SoVITS/prepare_datasets/1-get-text.py',
  hubert: 'GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py',
  sv: 'GPT_SoVITS/prepare_datasets/2-get-sv.py',
  semantic: 'GPT_SoVITS/prepare_datasets/3-get-semantic.py',
  sovits: 'GPT_SoVITS/s2_train.py',
  gpt: 'GPT_SoVITS/s1_train.py',
}

// 进度从输出里读：声学模型每轮打印“====> Epoch: N”（从 1 数起），
// 语言模型的进度条是“Epoch N/M”（从 0 数起，M 是最后一轮的编号）。
const SOVITS_EPOCH = /====> Epoch: (\d+)/
const GPT_EPOCH = /Epoch (\d+)\/(\d+)/

// 那一侧的实验目录。
const W = computePlaceholders.workspace
const EXP = `${W}/exp`

/** 编排要用到的东西，由管理器提供。 */
export interface TrainingRunner {
  compute(): ComputeService
  useGpu(): boolean
  /** 不再接受新的计算、要停掉的时候中止。 */
  signal: AbortSignal
  /** GSV 环境不可用、插件已关闭时抛错。 */
  ensureAvailable(): Promise<void>
}

function nonEmptyFile(file: string, minBytes = 1): boolean {
  try {
    return statSync(file).size >= minBytes
  } catch {
    return false
  }
}

function dirHasFiles(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0
  } catch {
    return false
  }
}

// 清单的列用竖线隔开、一行一条，文本里的竖线和换行会把格式弄坏。
function cleanText(text: string): string {
  return text.replace(/[|\r\n]+/g, ' ').trim()
}

function checkName(name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`训练名只能是字母、数字、下划线和连字符：${name}`)
}

function outputMissing(what: string, path: string): AppError {
  return new AppError(502, ErrorCodes.gsvScriptFailed, `${what}结束了，但没有产出结果`, { path })
}

export function scriptFailed(script: string, result: ComputeRunResult): AppError {
  return new AppError(502, ErrorCodes.gsvScriptFailed, `GSV 环境里的脚本运行失败：${basename(script)}`, {
    script,
    exitCode: result.code,
    stdout: result.stdout.slice(-4000),
    stderr: result.stderr.slice(-4000),
  })
}

// 实验目录里哪些东西每一步都要带过去：特征和清单。权重、配置、另一段训练的存档用不上。
function isFeature(relative: string): boolean {
  const top = relative.split('/')[0]!
  return !(top === 'weights' || top.startsWith('logs_s') || top.startsWith('config_') || top === 'outputs.json')
}

export class GsvTrainer {
  constructor(private readonly runner: TrainingRunner) {}

  private combined(run: GsvTrainingRun): AbortSignal {
    return run.signal ? AbortSignal.any([run.signal, this.runner.signal]) : this.runner.signal
  }

  // 在 GSV 环境里跑一个 GSV 自带的脚本，工作目录是 GSV 目录。非零退出报 GSV 脚本失败。
  private async gsv(
    ws: ComputeWorkspace,
    script: string,
    run: GsvTrainingRun,
    options: { args?: string[]; vars?: Record<string, string>; onLine?: (line: string) => void } = {},
  ): Promise<void> {
    const result = await ws.run({
      environment: 'gsv',
      script: { builtin: script },
      args: options.args,
      vars: options.vars,
      cwd: 'source',
      signal: this.combined(run),
      onLine: (line) => {
        run.onLine?.(line)
        options.onLine?.(line)
      },
    })
    if (result.code !== 0) throw scriptFailed(script, result)
  }

  // 取回实验目录里以这些前缀开头的文件。
  private async fetch(ws: ComputeWorkspace, expDir: string, prefixes: string[]): Promise<void> {
    for (const entry of await ws.list('exp')) {
      const relative = entry.path.slice('exp/'.length)
      if (!prefixes.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`))) continue
      const file = join(expDir, relative)
      if (existsSync(file) && statSync(file).size === entry.size) continue
      await ws.download(entry.path, file)
    }
  }

  // 先备好这一步要的模型（缺的下载，进度进任务日志），再独占显卡、开工作目录。
  private async withWorkspace<T>(models: string[], run: GsvTrainingRun, fn: (ws: ComputeWorkspace) => Promise<T>): Promise<T> {
    await this.runner.ensureAvailable()
    // 下载占这一步的前四分之一；特征提取正好四步，第一步做完时进度也落在四分之一上，不会跳回去。
    await this.runner.compute().ensureModels(models, {
      onLine: run.onLine,
      onProgress: (fraction) => run.onProgress?.(fraction * 0.25),
      signal: this.combined(run),
    })
    // 训练要独占整张显卡：推理服务还占着就由租约模块让它停。
    const compute = this.runner.compute()
    return compute.resources.using({ kind: 'gpu' }, { label: 'GSV 训练', gpu: 'exclusive', signal: this.combined(run) }, () =>
      compute.withWorkspace(fn),
    )
  }

  async extractFeatures(input: GsvFeatureInput): Promise<void> {
    if (!input.entries.length) {
      throw new AppError(422, ErrorCodes.invalidRequest, '训练清单是空的，没有可用的切片')
    }
    const { expDir, version } = input
    mkdirSync(expDir, { recursive: true })
    const names = new Set<string>()
    for (const entry of input.entries) {
      const name = basename(entry.audio)
      if (names.has(name)) throw new Error(`训练清单里的文件名重复：${name}`)
      names.add(name)
    }

    await this.withWorkspace(featureModels(version), input, async (ws) => {
      for (const entry of input.entries) await ws.upload(`wavs/${basename(entry.audio)}`, entry.audio)
      // 清单只在这里写，下面四步的 inp_text 都是它。音频写那一侧的完整路径、inp_wav_dir 留空，脚本就直接按清单读。
      const lines = input.entries.map((entry) => `${W}/wavs/${basename(entry.audio)}|cyrano|${entry.language}|${cleanText(entry.text)}`)
      await ws.write('exp/train.list', `${lines.join('\n')}\n`, { template: true })
      // 上次做完的特征一起带过去，各脚本会自己跳过做过的切片。
      await ws.uploadDir('exp', expDir, { exclude: (path) => !isFeature(path) || path === 'train.list' })

      const common: Record<string, string> = {
        inp_text: `${EXP}/train.list`,
        inp_wav_dir: '',
        exp_name: basename(expDir),
        opt_dir: EXP,
        i_part: '0',
        all_parts: '1',
        _CUDA_VISIBLE_DEVICES: '0',
        is_half: this.runner.useGpu() ? 'True' : 'False',
        version,
      }
      const steps = version === 'v2Pro' || version === 'v2ProPlus' ? 4 : 3
      let done = 0
      const advance = () => input.onProgress?.(++done / steps)

      // 一、文本特征。做完的跳过：合并后的文件在且不空。
      const textFile = join(expDir, '2-name2text.txt')
      if (!nonEmptyFile(textFile, 2)) {
        await this.gsv(ws, SCRIPTS.text, input, { vars: { ...common, bert_pretrained_dir: BERT_DIR } })
        await this.fetch(ws, expDir, ['2-name2text-0.txt', '3-bert'])
        const part = join(expDir, '2-name2text-0.txt')
        if (!nonEmptyFile(part, 2)) throw outputMissing('文本特征提取', part)
        await rename(part, textFile)
      }
      advance()

      // 二、声学特征（并重采样到 32k）；三、v2Pro 系列多一步音色特征。两步都会自己跳过做过的切片。
      const ssl = { ...common, cnhubert_base_dir: HUBERT_DIR, sv_path: SV_PATH }
      await this.gsv(ws, SCRIPTS.hubert, input, { vars: ssl })
      await this.fetch(ws, expDir, ['4-cnhubert', '5-wav32k'])
      if (!dirHasFiles(join(expDir, '4-cnhubert'))) throw outputMissing('声学特征提取', join(expDir, '4-cnhubert'))
      advance()
      if (steps === 4) {
        await this.gsv(ws, SCRIPTS.sv, input, { vars: ssl })
        await this.fetch(ws, expDir, ['7-sv_cn'])
        if (!dirHasFiles(join(expDir, '7-sv_cn'))) throw outputMissing('音色特征提取', join(expDir, '7-sv_cn'))
        advance()
      }

      // 四、语义特征。合并时加上表头；官方界面把不到 31 字节的文件当作没做完。
      const semanticFile = join(expDir, '6-name2semantic.tsv')
      if (!nonEmptyFile(semanticFile, 31)) {
        const vars = { ...common, pretrained_s2G: sovitsPretrained(version).g, s2config_path: s2Template(version) }
        await this.gsv(ws, SCRIPTS.semantic, input, { vars })
        await this.fetch(ws, expDir, ['6-name2semantic-0.tsv'])
        const part = join(expDir, '6-name2semantic-0.tsv')
        if (!nonEmptyFile(part)) throw outputMissing('语义特征提取', part)
        const body = readFileSync(part, 'utf8').replace(/\n+$/, '')
        await writeFile(semanticFile, `item_name\tsemantic_audio\n${body}\n`)
        await rm(part, { force: true })
      }
      advance()
    })
  }

  // 按模板加覆盖项生成训练配置。模板在 GSV 目录里，所以配置在那一侧生成；覆盖项里的路径写占位符。
  private async makeConfig(ws: ComputeWorkspace, run: GsvTrainingRun, template: string, overrides: unknown, output: string) {
    await ws.upload('make_config.py', configScript)
    await ws.write(`${output}.overrides.json`, JSON.stringify(overrides), { template: true })
    const result = await ws.run({
      environment: 'gsv',
      script: { path: 'make_config.py' },
      args: [template, `${W}/${output}.overrides.json`, `${W}/${output}`],
      cwd: 'source',
      signal: this.combined(run),
      onLine: run.onLine,
    })
    if (result.code !== 0) throw scriptFailed('make_config.py', result)
  }

  private requireFeatures(expDir: string): void {
    for (const file of ['2-name2text.txt', '6-name2semantic.tsv']) {
      if (!nonEmptyFile(join(expDir, file))) {
        throw AppError.conflict('还没有做完特征提取', ErrorCodes.invalidRequest, { expDir })
      }
    }
  }

  async trainSovits(input: GsvTrainInput): Promise<GsvTrainResult> {
    checkName(input.name)
    this.requireFeatures(input.expDir)
    const { expDir, version } = input
    const half = this.runner.useGpu()
    const logs = `logs_s2_${version}`
    mkdirSync(join(expDir, logs), { recursive: true })

    // 与官方界面相同的改法。脚本只在轮数是“每几轮存一次”的倍数时存权重和存档，
    // 取能整除总轮数、又不超过 4 的最大间隔：最后一轮一定存下，中途也有存档可接着训。
    const saveEvery = [4, 3, 2, 1].find((every) => input.epochs % every === 0)!
    const overrides = {
      train: {
        batch_size: half ? input.batchSize : Math.max(1, Math.floor(input.batchSize / 2)),
        epochs: input.epochs,
        text_low_lr_rate: 0.4,
        pretrained_s2G: sovitsPretrained(version).g,
        pretrained_s2D: sovitsPretrained(version).d,
        if_save_latest: true,
        if_save_every_weights: true,
        save_every_epoch: saveEvery,
        gpu_numbers: '0',
        grad_ckpt: false,
        lora_rank: '32',
        ...(half ? {} : { fp16_run: false }),
      },
      model: { version },
      data: { exp_dir: EXP },
      s2_ckpt_dir: EXP,
      save_weight_dir: `${EXP}/weights/sovits`,
      name: input.name,
      version,
    }

    return this.withWorkspace([`gsv/pretrained#sovits-${version}`], input, async (ws) => {
      // 特征和续训存档带过去：有存档就从存档接着训。
      await ws.uploadDir('exp', expDir, { exclude: (path) => !(isFeature(path) || path.startsWith(`${logs}/`)) })
      await ws.write(`exp/${logs}/.keep`, '')
      // 训练脚本不建权重目录，目录不在时只是悄悄不存权重。
      await ws.write('exp/weights/sovits/.keep', '')
      try {
        await this.makeConfig(ws, input, s2Template(version), overrides, 'exp/config_s2.json')
        await this.gsv(ws, SCRIPTS.sovits, input, {
          args: ['--config', `${EXP}/config_s2.json`],
          onLine: (line) => {
            const match = SOVITS_EPOCH.exec(line)
            if (match) input.onProgress?.(Math.min(1, Number(match[1]) / input.epochs))
          },
        })
      } finally {
        // 不论成败都把存档取回来，下次从这里接着训。
        await this.fetch(ws, expDir, [logs]).catch(() => undefined)
      }

      // 权重名是“名字_e轮数_s步数.pth”，步数事先不知道，按前后缀找。
      const prefix = `${input.name}_e${input.epochs}_s`
      const found = (await ws.list('exp/weights/sovits')).find((entry) => {
        const name = basename(entry.path)
        return name.startsWith(prefix) && name.endsWith('.pth')
      })
      if (!found) throw outputMissing('声学模型训练', join(expDir, 'weights', 'sovits', `${prefix}*.pth`))
      // 中途存下的权重用不上，不取回来。
      const file = join(expDir, 'weights', 'sovits', basename(found.path))
      await ws.download(found.path, file)
      input.onProgress?.(1)
      return { file }
    })
  }

  async trainGpt(input: GsvTrainInput): Promise<GsvTrainResult> {
    checkName(input.name)
    this.requireFeatures(input.expDir)
    const { expDir, version } = input
    const half = this.runner.useGpu()
    const logs = `logs_s1_${version}`

    const overrides = {
      train: {
        batch_size: half ? input.batchSize : Math.max(1, Math.floor(input.batchSize / 2)),
        epochs: input.epochs,
        save_every_n_epoch: input.epochs,
        if_save_every_weights: true,
        if_save_latest: true,
        if_dpo: false,
        half_weights_save_dir: `${EXP}/weights/gpt`,
        exp_name: input.name,
        ...(half ? {} : { precision: '32' }),
      },
      pretrained_s1: GPT_PRETRAINED,
      train_semantic_path: `${EXP}/6-name2semantic.tsv`,
      train_phoneme_path: `${EXP}/2-name2text.txt`,
      output_dir: `${EXP}/${logs}`,
    }

    return this.withWorkspace(['gsv/pretrained#gpt-base'], input, async (ws) => {
      await ws.uploadDir('exp', expDir, { exclude: (path) => !isFeature(path) })
      await ws.write(`exp/${logs}/.keep`, '')
      await ws.write('exp/weights/gpt/.keep', '')
      await this.makeConfig(ws, input, S1_TEMPLATE, overrides, 'exp/config_s1.yaml')
      // 官方界面在自己进程里设的两个环境变量，这里显式传进去。
      await this.gsv(ws, SCRIPTS.gpt, input, {
        args: ['--config_file', `${EXP}/config_s1.yaml`],
        vars: { _CUDA_VISIBLE_DEVICES: '0', hz: '25hz' },
        onLine: (line) => {
          const match = GPT_EPOCH.exec(line)
          if (match) input.onProgress?.(Math.min(1, Number(match[1]) / (Number(match[2]) + 1)))
        },
      })
      // 存权重时不打印任何东西，只能看文件在不在。
      const name = `${input.name}-e${input.epochs}.ckpt`
      const found = (await ws.list('exp/weights/gpt')).find((entry) => basename(entry.path) === name)
      const file = join(expDir, 'weights', 'gpt', name)
      if (!found) throw outputMissing('语言模型训练', file)
      await ws.download(found.path, file)
      input.onProgress?.(1)
      return { file }
    })
  }
}
