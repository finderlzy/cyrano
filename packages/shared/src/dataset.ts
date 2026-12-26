// 数据集插件的共享约定：数据集、素材、切片、清洗步骤的形状（前后端共用），
// 以及清洗步骤扩展点和给训练插件用的服务。
// 清洗步骤插件和训练插件只依赖这里的接口，不引用数据集插件的代码。
import type { GsvTrainingEntry } from './gsv'
import type { Language } from './character'

/** 数据集的状态：空闲，或正在清洗（以最近一次清洗任务为准）。 */
export type DatasetStatus = 'idle' | 'preprocessing'
export const datasetStatuses: readonly DatasetStatus[] = ['idle', 'preprocessing']

export interface Dataset {
  id: number
  characterId: number
  /** 取角色当前的语言。 */
  language: Language
  status: DatasetStatus
  /** 三段版本号，如 1.1.0，跟着素材走；校对和清洗不改它。 */
  version: string
  /** 版本号最近一次变化的时间；没变过等于创建时间。 */
  updatedAt: string
  /** 最近一次清洗的任务；还没清洗过为 null。 */
  taskId: number | null
  /** 用户声明素材已经切好：发起清洗时后端自动跳过切片，可以撤回。删除或整体更换数据集时清零。 */
  presliced: boolean
  materialCount: number
  /** 等着常规清洗的素材：还没清洗过的，不含导入的已清洗音频。 */
  pendingMaterialCount: number
  /** 全部切片，含已剔除的。 */
  sliceCount: number
  /** 没剔除的切片。 */
  keptSliceCount: number
  /** 没剔除又有质检提示的切片；列表里这些排在最前面。 */
  flaggedSliceCount: number
  /** 没剔除、提示里有 text_empty 或 speech_rate 的切片；这些可以重新识别。 */
  reRecognizeSliceCount: number
  /** 没剔除又没校对的切片；为 0 且没剔除的切片不为 0，才能训练。 */
  unreviewedCount: number
  /** 没剔除的切片的总时长，秒。 */
  totalDuration: number
  createdAt: string
}

/** 一份原始素材（音频或视频）。 */
export interface Material {
  id: number
  datasetId: number
  /** 上传时的文件名。 */
  name: string
  /** 字节。 */
  size: number
  /** 秒。 */
  duration: number
  /** 是否已经清洗过（它的切片已经收进数据集）。 */
  cleaned: boolean
  createdAt: string
}

/**
 * 质检提示：
 * too_short 过短，too_long 过长，text_empty 文本为空，
 * speech_rate 文本长度和时长对不上（多半是识别错了），too_quiet 音量太小，clipping 爆音。
 */
export type SliceHint = 'too_short' | 'too_long' | 'text_empty' | 'speech_rate' | 'too_quiet' | 'clipping'
export const sliceHints: readonly SliceHint[] = ['too_short', 'too_long', 'text_empty', 'speech_rate', 'too_quiet', 'clipping']

export interface Slice {
  id: number
  datasetId: number
  /** 它是从哪份素材切出来的。 */
  materialId: number | null
  /** 在数据集里的先后，从 1 开始。 */
  index: number
  /** 秒。 */
  duration: number
  text: string
  excluded: boolean
  /** 校对过没有：确认校对完成时，没校对的都标成已校对；改文本和剔除不改它。 */
  reviewed: boolean
  hints: SliceHint[]
}

/** GET /api/preprocess/steps 的一项。 */
export interface PreprocessStep {
  id: string
  title: string
  description: string
  /** 在流水线里的位置，小的在前。 */
  order: number
  skippable: boolean
  /** 提供它的插件。 */
  plugin: string | null
}

/** 清洗步骤执行时拿到的东西。每次只处理一份素材：input 和 output 都是这一份素材的。 */
export interface PreprocessStepContext {
  dataset: { id: number; characterId: number; language: Language }
  /** 这份素材上一步产出的音频所在的目录（第一步拿到的是转成 WAV 的素材）。 */
  input: string
  /** 这一步把产出的音频写进这个空目录。 */
  output: string
  /** 上一步给出的文本，键是 input 里的文件名。 */
  texts: Record<string, string>
  signal: AbortSignal
  progress(fraction: number): void
  log(line: string): void
}

export interface PreprocessStepResult {
  /** 这一步认出的文本，键是 output 里的文件名。不给就沿用上一步的（按文件名对应）。 */
  texts?: Record<string, string>
}

/** 一次处理多份素材时交给插件的一项。 */
export interface PreprocessStepItem {
  /** 素材编号，结果的文本按它认领。 */
  materialId: number
  /** 素材上传时的文件名，写日志用。 */
  name: string
  /** 这份素材上一步产出的音频所在的目录。 */
  input: string
  /** 这份素材这一步的产出目录，已经建好并且是空的。 */
  output: string
  /** 上一步给出的文本，键是 input 里的文件名。 */
  texts: Record<string, string>
}

/** 一次处理多份素材时拿到的东西：适合把模型只加载一次的步骤（例如语音识别）。 */
export interface PreprocessStepBatchContext {
  dataset: { id: number; characterId: number; language: Language }
  items: PreprocessStepItem[]
  signal: AbortSignal
  /** 这一批的总进度，0 到 1。 */
  progress(fraction: number): void
  log(line: string): void
  /**
   * 一份素材这一步做完了（产出已经写进它的 output）就调一次，流水线当场把它放到位：
   * 之后这一步再出错或被取消，继续时这一份不用重做。texts 同 PreprocessStepBatchResult 里这一份的。
   * 不调也行，runMany 返回后没报过的一起放到位。
   */
  done(materialId: number, texts?: Record<string, string>): Promise<void>
}

export interface PreprocessStepBatchResult {
  /** 各份素材认出的文本：外层键是素材编号，内层键是 output 里的文件名。不给就按文件名沿用上一步的。 */
  texts?: Record<number, Record<string, string>>
}

/** 清洗步骤插件登记的一个步骤。 */
export interface PreprocessStepProvider {
  id: string
  title: string
  description: string
  order: number
  skippable: boolean
  run(context: PreprocessStepContext): Promise<PreprocessStepResult | void>
  /**
   * 一次处理多份素材。实现了它，流水线把这一步所有没做完的素材一起交来，
   * 适合要把模型只加载一次的步骤；不实现时逐份调用 run。
   */
  runMany?(context: PreprocessStepBatchContext): Promise<PreprocessStepBatchResult | void>
}

/** 发起训练时从数据集拿到的快照：版本号和用哪些切片，之后数据集怎么改都不影响它。 */
export interface DatasetTrainingSnapshot {
  datasetId: number
  version: string
  /** 没剔除的切片，按先后排列。 */
  sliceIds: number[]
}

export interface DatasetService {
  /**
   * 登记一个清洗步骤。登记挂在调用方名下，调用方关闭时自动撤销：
   * 步骤从步骤列表里消失，之后发起的清洗里也没有它。编号不能重复。
   */
  registerStep(provider: PreprocessStepProvider): void
  /** 当前登记着的步骤，按流水线顺序排列。 */
  steps(): PreprocessStep[]
  get(id: number): Dataset | undefined
  /** 角色唯一的一份数据集。 */
  getByCharacter(characterId: number): Dataset | undefined
  /**
   * 训练前的快照：至少有一段没剔除的切片；默认要求全部校对，RVC 可选择不要求校对。
   * 数据集不存在抛 404，没校对完抛 409（dataset_not_reviewed），没有可用的切片抛 409（dataset_no_slices）。
   */
  trainingSnapshot(characterId: number, options?: { requireReviewed?: boolean }): DatasetTrainingSnapshot
  /**
   * 按快照里的切片编号取训练清单。数据集在训练开始后又改了、有切片已经不在，抛 409。
   */
  trainingEntries(datasetId: number, sliceIds: number[]): GsvTrainingEntry[]
}

declare module 'cordis' {
  interface Context {
    dataset: DatasetService
  }
  interface Events {
    /** 数据集删掉了（数据集插件用 parallel 发出，等各监听方做完）。训练插件据此清掉它的训练中间产物。 */
    'dataset/deleted'(dataset: Dataset): void | Promise<void>
  }
}
