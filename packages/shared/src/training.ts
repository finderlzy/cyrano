// 训练插件的共享约定：训练记录和训练参数的形状（前后端共用）。
import type { ModelVersion } from './gsv-model'
import type { TaskStatus } from './task'

/** 训练参数：发起时可选，不填用默认值。 */
export interface TrainingParams {
  /** 声学模型（SoVITS）训练轮数。 */
  sovitsEpochs: number
  /** 语言模型（GPT）训练轮数。 */
  gptEpochs: number
  /** 每批几条。显存小就调小。 */
  batchSize: number
}

/** 每个参数的范围和默认值。范围取 GSV 官方界面滑块的范围。 */
export const trainingParamSpecs: Record<keyof TrainingParams, { title: string; min: number; max: number; default: number }> = {
  sovitsEpochs: { title: '声学模型训练轮数', min: 1, max: 50, default: 8 },
  gptEpochs: { title: '语言模型训练轮数', min: 1, max: 50, default: 15 },
  batchSize: { title: '每批条数', min: 1, max: 40, default: 4 },
}

export interface Training {
  id: number
  characterId: number
  /** 训练时用的数据集；数据集之后被删了，这个编号只当历史。 */
  datasetId: number
  /** 训练开始时数据集的版本号。 */
  datasetVersion: string
  /** 训练开始时记下的切片：用了哪些，之后数据集怎么改都不变。 */
  sliceIds: number[]
  baseModel: ModelVersion
  /** 训练成功后登记的模型叫这个名字。 */
  modelName: string
  /** 实际用的参数，没填的已换成默认值。 */
  params: TrainingParams
  taskId: number
  /** 所属任务当前的状态。 */
  status: TaskStatus
  /** 自动登记的模型；还没登记为 null。 */
  modelId: number | null
  createdAt: string
}
