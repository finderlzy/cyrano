// GSV 适配插件对其他插件提供的服务。
// GSV 的细节（推理服务的参数名、脚本怎么编排、权重怎么认）只在 GSV 适配插件里，
// 别的插件只用这里的接口；文件给宿主上的路径，由 GSV 适配插件经计算端交过去。
import type { GsvStatus } from './environment'
import type { Language } from './character'
import type { ModelVersion } from './gsv-model'

/** 一对配套的权重。 */
export interface GsvModel {
  /** 语言模型（GPT）权重文件的绝对路径。 */
  gptPath: string
  /** 声学模型（SoVITS）权重文件的绝对路径。 */
  sovitsPath: string
  /** 在环境状态里显示的名字；不给就用声学模型的文件名。 */
  label?: string
}

/**
 * 合成时可调的参数，用 Cyrano 自己的说法；换成 GSV 的参数名由 GSV 适配插件负责。
 * 没给的不传给 GSV，由 GSV 取它的默认值。
 */
export interface GsvSynthesisOptions {
  /** 语速倍数，1 为原速。 */
  speed?: number
}

/** 一次合成要的东西。参考文本和语言由调用方按登记的那一份传入。 */
export interface GsvSynthesisRequest {
  model: GsvModel
  text: string
  /** GSV 的语言写法，例如 zh、ja、auto。 */
  textLang: string
  refAudioPath: string
  promptText: string
  promptLang: string
  /** 调参插件给出的参数。 */
  options?: GsvSynthesisOptions
  /** 按 GSV 推理服务的参数名原样传过去的参数，只供测试和排查用；业务代码用 options。 */
  params?: Record<string, unknown>
}

export interface GsvAudio {
  audio: Buffer
  /** 例如 audio/wav。 */
  mediaType: string
}

/** 从权重文件识别出的版本，写法与 GSV 一致，例如 v2Pro、v2ProPlus、v2、v4。 */
export interface GsvWeightsInfo {
  version: string
}

/** 训练清单里的一条：一段切片和它的文本。 */
export interface GsvTrainingEntry {
  /** 音频文件在宿主上的绝对路径。文件名在清单里必须唯一，GSV 按文件名存特征。 */
  audio: string
  text: string
  language: Language
}

/** 特征提取和训练共用的部分。 */
export interface GsvTrainingRun {
  /** 底模版本，也是训练出的模型版本。 */
  version: ModelVersion
  /** 本次训练在宿主上的实验目录（绝对路径）：特征、续训存档、权重都取回到这里，同一个目录重做时接着做。 */
  expDir: string
  signal?: AbortSignal
  onLine?: (line: string) => void
  /** 这一步的进度，0 到 1。 */
  onProgress?: (fraction: number) => void
}

export interface GsvFeatureInput extends GsvTrainingRun {
  entries: GsvTrainingEntry[]
}

export interface GsvTrainInput extends GsvTrainingRun {
  /** 权重文件名的前缀，只能是字母、数字、下划线和连字符。 */
  name: string
  epochs: number
  batchSize: number
}

export interface GsvTrainResult {
  /** 训练出的权重文件在宿主上的绝对路径，在实验目录里。 */
  file: string
}

/**
 * 推理服务的扩展：别的插件借它给推理服务补启动文件、环境变量，以及给每次合成请求补参数。
 * 登记后只管“补”，不能改 Cyrano 自己的那份：
 * - files：只能新增文件，不能用 Cyrano 自己写的文件名（tts_infer.yaml），也不能与别的扩展重名；
 * - vars：同名变量只有 PYTHONPATH 会合并（按登记先后拼接，再接上 GSV 环境自带的路径），
 *   其余同名且取值不同的拒绝登记；
 * - requestParams：与 Cyrano 自己要传的参数同名时以 Cyrano 的为准（静默忽略）；
 *   与别的扩展同名且取值不同的拒绝登记。
 * 启动配置（files、vars）变了，推理服务会在当前合成做完后停掉，下次合成按新配置拉起。
 */
export interface GsvExtension {
  /** 扩展名，同名只能登记一个。 */
  name: string
  /** 启动前写进推理服务临时目录的小文本文件，键是相对路径。 */
  files?: Record<string, string>
  /** 推理服务的环境变量。取值里可以用 computePlaceholders 的占位符，例如服务目录。 */
  vars?: Record<string, string>
  /** 补进每次 /tts 请求体的参数，按 GSV 推理服务的参数名写。 */
  requestParams?: Record<string, unknown>
}

export interface GsvService {
  /**
   * 登记推理服务的扩展。登记挂在调用方名下，调用方关闭时自动撤销。
   * 登记或撤销改变了启动配置，在跑的推理服务会在当前合成做完后停掉，下次合成按新配置拉起。
   * 规则不符（重名、文件或变量冲突、文件名不合法）抛错，登记不生效。
   */
  registerExtension(extension: GsvExtension): void
  /** 推理服务当前的状态和已加载的模型。 */
  status(): GsvStatus
  /**
   * 拉起推理服务并直接装上这对权重（不先装底模）；已经在跑就换成它。
   * 计算容器里的 GSV 环境不可用时抛 409 environment_not_ready。
   */
  start(model: GsvModel): Promise<void>
  /** 停掉推理服务，等进程整组退出后返回，显存随之释放。 */
  stop(): Promise<void>
  /** 让推理服务换上这对权重；没在跑就先拉起。和合成互斥，不会换到一半。 */
  loadModel(model: GsvModel): Promise<void>
  /** 用指定的模型合成，需要时先拉起推理服务、切换模型。 */
  synthesize(request: GsvSynthesisRequest): Promise<GsvAudio>
  /** 识别一对权重的版本。文件不对或两份版本对不上抛 422。 */
  identifyWeights(model: Pick<GsvModel, 'gptPath' | 'sovitsPath'>): Promise<GsvWeightsInfo>
  /**
   * 特征提取：写训练清单，按官方界面的顺序跑文本、声学、说话人（v2Pro 系列）、语义四步。
   * 清单只在这里写一次，四步都读这一份。已做完的子步骤重做时跳过。
   */
  extractFeatures(input: GsvFeatureInput): Promise<void>
  /** 声学模型（SoVITS）训练，需先做完特征提取。有续训存档时从存档接着训。 */
  trainSovits(input: GsvTrainInput): Promise<GsvTrainResult>
  /** 语言模型（GPT）训练，需先做完特征提取。 */
  trainGpt(input: GsvTrainInput): Promise<GsvTrainResult>
}

declare module 'cordis' {
  interface Context {
    gsv: GsvService
  }
}
