// RVC 引擎的共享约定：模型、训练、推理记录及适配服务接口。
import type { TaskStatus } from './task'

export const rvcPitchMethods = ['rmvpe', 'harvest'] as const
export type RvcPitchMethod = (typeof rvcPitchMethods)[number]

export interface RvcTrainingParams {
  epochs: number
  batchSize: number
  pitchMethod: RvcPitchMethod
}

export const rvcTrainingParamSpecs = {
  epochs: { title: '训练轮数', min: 1, max: 1000, default: 200 },
  batchSize: { title: '每批条数', min: 1, max: 32, default: 4 },
} as const

/** 变调的取值范围，单位半音。 */
export const rvcPitchShiftRange = { min: -24, max: 24 } as const

/**
 * 按模型和输入的音高中位数（赫兹）算建议变调：四舍五入（12 × log2（模型 ÷ 输入）），限制在范围内。
 * 任一边缺失或不是正数时没有建议值，返回 null。
 */
export function suggestPitchShift(modelMedian: number | null, inputMedian: number | null): number | null {
  const valid = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0
  if (!valid(modelMedian) || !valid(inputMedian)) return null
  const shift = Math.round(12 * Math.log2(modelMedian / inputMedian))
  return Math.min(rvcPitchShiftRange.max, Math.max(rvcPitchShiftRange.min, shift))
}

export interface RvcModel {
  id: number
  characterId: number
  name: string
  source: 'trained' | 'imported'
  trainingId: number | null
  datasetVersion: string | null
  sampleRate: 40000
  version: 2
  params: RvcTrainingParams | null
  epochs: number | null
  pitchMethod: RvcPitchMethod | null
  /** 训练数据的音高中位数（赫兹）；导入的模型为 null。 */
  pitchMedian: number | null
  hasIndex: boolean
  /** 配音时默认选用的模型；一个角色至多一个，角色的第一个模型自动成为默认。 */
  isDefault: boolean
  createdAt: string
}

export interface RvcTraining {
  id: number
  characterId: number
  datasetId: number
  datasetVersion: string
  sliceIds: number[]
  modelName: string
  params: RvcTrainingParams
  taskId: number
  status: TaskStatus
  modelId: number | null
  createdAt: string
}

export interface RvcInference {
  id: number
  characterId: number
  modelId: number
  inputName: string
  duration: number
  pitchMethod: RvcPitchMethod
  /** 本次是否自动取变调（发起时没填）。 */
  pitchShiftAuto: boolean
  /** 实际用的变调（半音）；自动且任务还没量出输入音高时为 null。 */
  pitchShift: number | null
  suggestedPitchShift: number | null
  inputPitchMedian: number | null
  /** 发起时模型的音高中位数，随记录保留。 */
  modelPitchMedian: number | null
  taskId: number
  status: TaskStatus
  createdAt: string
}

export interface RvcTrainingInput {
  entries: Array<{ audio: string }>
  outputDir: string
  params: RvcTrainingParams
  signal?: AbortSignal
  onLine?: (line: string) => void
  onProgress?: (fraction: number) => void
}

export interface RvcTrainingOutput {
  weights: string
  index: string | null
  /** 训练数据的音高中位数（赫兹）；量不出时为 null。 */
  pitchMedian: number | null
}

export interface RvcConversionInput {
  audio: string
  weights: string
  index: string | null
  pitchMethod: RvcPitchMethod
  /** 变调（半音）；null 表示自动，按建议值。 */
  pitchShift: number | null
  /** 模型的音高中位数，自动变调和算建议值要用；没有时为 null。 */
  modelPitchMedian: number | null
  output: string
  signal?: AbortSignal
  onLine?: (line: string) => void
  onProgress?: (fraction: number) => void
}

export interface RvcConversionResult {
  pitchShift: number
  suggestedPitchShift: number | null
  inputPitchMedian: number | null
}

export interface RvcModelInfo {
  sampleRate: number
  version: number
}

export interface RvcModelFiles {
  weights: string
  index: string | null
}

export interface RegisterRvcModelInput {
  name: string
  weights: string
  index: string | null
  source: 'trained' | 'imported'
  trainingId?: number
  datasetVersion?: string
  params?: RvcTrainingParams
  pitchMedian?: number | null
}

export interface RvcModelService {
  getModel(id: number): RvcModel | undefined
  getTrainingModel(trainingId: number): RvcModel | undefined
  listModels(characterId: number): RvcModel[]
  files(id: number): RvcModelFiles | undefined
  registerModel(characterId: number, input: RegisterRvcModelInput): Promise<RvcModel>
  removeModel(id: number): Promise<void>
}

export interface RvcTrainingService {
  getTraining(id: number): RvcTraining | undefined
  listTrainings(characterId?: number): RvcTraining[]
}

export interface RvcInferenceService {
  getInference(id: number): RvcInference | undefined
}

export interface RvcService {
  inspectModel(file: string): Promise<RvcModelInfo>
  train(input: RvcTrainingInput): Promise<RvcTrainingOutput>
  convert(input: RvcConversionInput): Promise<RvcConversionResult>
}

declare module 'cordis' {
  interface Context {
    rvc: RvcService
    rvcModel: RvcModelService
    rvcTraining: RvcTrainingService
    rvcInference: RvcInferenceService
  }
}
