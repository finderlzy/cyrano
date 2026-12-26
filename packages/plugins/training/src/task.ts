// 训练任务的执行：特征提取 → 声学模型训练 → 语言模型训练 → 登记模型。
// 前三步交给 GSV 适配插件，训练清单按训练开始时记下的切片从数据集插件取；最后一步把权重交给 GSV 模型插件登记。
// 每步的结果写在实验目录里，重试时任务队列跳过做完的步骤，后面的步骤照样找得到前面的结果。
import { readFileSync } from 'node:fs'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { ErrorCodes, type TaskTypeDefinition } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { TrainingStore } from './store'

/** 训练任务交给任务队列的参数：只存记录编号，其余每次从记录里读，重启后也能接着做。 */
export interface TrainingPayload {
  trainingId: number
}

export const trainingSteps = [
  { id: 'extract', name: '特征提取' },
  { id: 'sovits', name: '声学模型训练' },
  { id: 'gpt', name: '语言模型训练' },
  // 登记只是几秒的事，权重 0：不占总进度，也不让剩余时间往它身上推。
  { id: 'register', name: '登记模型', weight: 0 },
]

interface Outputs {
  sovits?: string
  gpt?: string
}

const outputsFile = (dir: string) => join(dir, 'outputs.json')

/**
 * 训练成功、模型登记好以后清掉这次训练留下的东西：
 * 续训存档（logs_s1_*、logs_s2_*）、中间权重、训练配置和产物记录。
 * 预处理特征和训练清单留着，以后重训还要用；失败或中途停下时不调用，续训要靠存档。
 */
export async function cleanupTrainingArtifacts(expDir: string): Promise<void> {
  for (const entry of await readdir(expDir)) {
    if (
      entry.startsWith('logs_s1') ||
      entry.startsWith('logs_s2') ||
      entry === 'weights' ||
      entry.startsWith('config_') ||
      entry === 'outputs.json'
    ) {
      await rm(join(expDir, entry), { recursive: true, force: true })
    }
  }
}

function readOutputs(dir: string): Outputs {
  try {
    return JSON.parse(readFileSync(outputsFile(dir), 'utf8')) as Outputs
  } catch {
    return {}
  }
}

export function trainingTask(ctx: Context, store: TrainingStore): TaskTypeDefinition<TrainingPayload> {
  return {
    type: 'training',
    async run({ step, payload, signal, progress, log }) {
      const training = store.get(payload.trainingId)
      if (!training) throw AppError.notFound('训练记录不存在', ErrorCodes.trainingNotFound)
      const expDir = store.dir(training.id)
      const common = { version: training.baseModel, expDir, signal, onLine: log, onProgress: progress }
      // 权重文件名只用编号，免得模型名字里的字符让 GSV 的脚本出错。
      const name = `t${training.id}`
      const save = async (patch: Outputs) => {
        await writeFile(outputsFile(expDir), JSON.stringify({ ...readOutputs(expDir), ...patch }))
      }

      if (step === 'extract') {
        // 清单只从数据集插件取这一次，交给 GSV 适配插件写成文件，特征提取的四步都读那一份。
        // 按训练开始时记下的切片取：数据集之后改了，缺了切片就失败，不会悄悄换一批。
        const entries = ctx.dataset.trainingEntries(training.datasetId, training.sliceIds)
        log(`训练清单：${entries.length} 段切片，底模 ${training.baseModel}`)
        await ctx.gsv.extractFeatures({ ...common, entries })
        return
      }
      if (step === 'sovits') {
        const { sovitsEpochs, batchSize } = training.params
        const result = await ctx.gsv.trainSovits({ ...common, name, epochs: sovitsEpochs, batchSize })
        await save({ sovits: result.file })
        return
      }
      if (step === 'gpt') {
        const { gptEpochs, batchSize } = training.params
        const result = await ctx.gsv.trainGpt({ ...common, name, epochs: gptEpochs, batchSize })
        await save({ gpt: result.file })
        return
      }
      if (step === 'register') {
        // 重试时模型可能已经登记好了：跳过登记，但清理再做一遍（清理是幂等的）。
        if (training.modelId === null) {
          const { sovits, gpt } = readOutputs(expDir)
          if (!sovits || !gpt) {
            throw new AppError(500, ErrorCodes.taskFailed, '训练出的权重不在了，请重新训练', { expDir })
          }
          // 登记前让 GSV 认一遍：版本对得上，才保证登记出的模型能直接用于推理。
          const { version } = await ctx.gsv.identifyWeights({ gptPath: gpt, sovitsPath: sovits })
          if (version !== training.baseModel) {
            throw new AppError(500, ErrorCodes.taskFailed, `训练出的权重是 ${version}，与底模 ${training.baseModel} 不符`, {
              version,
              baseModel: training.baseModel,
            })
          }
          const model = await ctx.gsvModel.registerTrainedModel(training.characterId, {
            name: training.modelName,
            gptFile: gpt,
            sovitsFile: sovits,
            version: training.baseModel,
            baseModel: training.baseModel,
            trainingId: training.id,
            datasetVersion: training.datasetVersion,
            transfer: 'move',
          })
          store.setModel(training.id, model.id)
          log(`已登记模型 ${model.id}：${model.name}（${model.version}）`)
        }
        // 模型和权重已经在 GSV 模型插件里了，存档和中间文件不再需要，删掉省空间。
        await cleanupTrainingArtifacts(expDir)
        return
      }
      throw new Error(`训练没有这一步：${step}`)
    },
  }
}
