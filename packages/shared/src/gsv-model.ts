// GSV 模型与参考音频插件对外的数据形状和服务。
// 推理、训练、数据集只依赖这里的接口，不引用它的代码。
import type { Language } from './character'

/** 首版支持的底模版本，也是模型的版本。 */
export type ModelVersion = 'v2Pro' | 'v2ProPlus'
export const modelVersions: readonly ModelVersion[] = ['v2Pro', 'v2ProPlus']

/** 参考音频时长的硬性范围（秒），含两端，来自 GSV 的检查。 */
export const REFERENCE_MIN_SECONDS = 3
export const REFERENCE_MAX_SECONDS = 10

export interface Reference {
  id: number
  characterId: number
  text: string
  language: Language
  /** 秒。 */
  duration: number
  note: string
  /** upload 上传，slice 从数据集切片登记。 */
  source: 'upload' | 'slice'
  sliceId: number | null
  createdAt: string
}

/** 一对配套的权重，对外是一个整体。 */
export interface VoiceModel {
  id: number
  characterId: number
  name: string
  note: string
  version: ModelVersion
  /** 基于哪个底模。导入的模型无从得知，为 null。 */
  baseModel: ModelVersion | null
  /** trained 训练得到，imported 导入。 */
  source: 'trained' | 'imported'
  trainingId: number | null
  /** 训练开始时数据集的版本号。导入的模型没有，为 null；之后数据集怎么改都不影响它。 */
  datasetVersion: string | null
  /** 配音时默认选用的模型；一个角色至多一个，角色的第一个模型自动成为默认。 */
  isDefault: boolean
  createdAt: string
}

/** 给其他插件用的参考音频，比对外多了文件位置。 */
export interface ReferenceFile extends Reference {
  path: string
}

/** 给其他插件用的模型，比对外多了权重位置。 */
export interface ModelFiles extends VoiceModel {
  gptPath: string
  sovitsPath: string
}

export type TransferMode = 'copy' | 'move'

export interface AddReferenceInput {
  /** 本机上的音频文件，服务会存一份进自己的目录。 */
  file: string
  text: string
  /** 不给就取角色的语言。 */
  language?: Language
  note?: string
  /** 来自数据集切片时填切片编号，仅作记录。 */
  sliceId?: number
  /** 默认复制；move 表示 file 是用完即弃的临时文件，直接拿走。 */
  transfer?: TransferMode
}

export interface RegisterTrainedModelInput {
  name: string
  note?: string
  gptFile: string
  sovitsFile: string
  version: ModelVersion
  baseModel: ModelVersion
  trainingId: number
  /** 训练开始时数据集的版本号。 */
  datasetVersion: string
  transfer?: TransferMode
}

/** 从切片登记参考音频时，由数据集插件提供的取数办法。 */
export interface SliceSource {
  /**
   * 取出已校对的切片的音频文件、识别文本和语言。找不到返回 null（接口回 404）；
   * 切片不属于该角色、切片还没校对等情况，直接抛带状态码的错误。
   */
  resolve(
    sliceId: number,
    characterId: number,
  ): Promise<{ file: string; text: string; language?: Language } | null>
}

export interface LastUsed {
  modelId?: number
  referenceId?: number
}

export interface GsvModelService {
  getReference(id: number): ReferenceFile | undefined
  getModel(id: number): ModelFiles | undefined
  /** 角色的全部模型，按登记先后（新的在后）。角色不存在抛 404。 */
  listModels(characterId: number): VoiceModel[]
  /** 角色的全部参考音频，按登记先后（新的在后）。角色不存在抛 404。 */
  listReferences(characterId: number): Reference[]
  /** 登记一条参考音频：检查时长和文本，存一份音频，不合要求抛 422。 */
  addReference(characterId: number, input: AddReferenceInput): Promise<Reference>
  /** 登记训练得到的模型。 */
  registerTrainedModel(characterId: number, input: RegisterTrainedModelInput): Promise<VoiceModel>
  /** 记下上次推理用的模型和参考音频；必须属于该角色，否则抛 422。 */
  setLastUsed(characterId: number, used: LastUsed): void
  /** 登记“从切片登记参考音频”的取数办法。插件关闭时自动撤销。 */
  registerSliceSource(source: SliceSource): void
}

declare module 'cordis' {
  interface Context {
    gsvModel: GsvModelService
  }
}
