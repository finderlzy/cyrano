// RVC 训练任务：train 一步经 RVC 适配在计算容器里训练并取回权重和索引，register 一步登记成模型。
// 两步分开，重试时已训好的不再训；登记可重复执行，已登记过的直接认领。
import { readFile, writeFile } from 'node:fs/promises'
import type { Context } from 'cordis'
import type { RvcTrainingOutput, TaskTypeDefinition } from '@cyrano/shared'
import type { RvcTrainingStore } from './store'

export interface RvcTrainingPayload {
  trainingId: number
}

const outputsFile = (dir: string) => `${dir}/outputs.json`

export function rvcTrainingTask(ctx: Context, store: RvcTrainingStore): TaskTypeDefinition<RvcTrainingPayload> {
  return {
    type: 'rvc-training',
    async run({ step, payload, signal, progress, log }) {
      const training = store.get(payload.trainingId)
      if (!training) throw new Error(`RVC training ${payload.trainingId} no longer exists`)
      const directory = store.dir(training.id)

      if (step === 'train') {
        const entries = ctx.dataset.trainingEntries(training.datasetId, training.sliceIds)
        log(`训练切片 ${entries.length} 段，数据集版本 ${training.datasetVersion}`)
        const output = await ctx.rvc.train({
          entries: entries.map(({ audio }) => ({ audio })),
          outputDir: directory,
          params: training.params,
          signal,
          onLine: log,
          onProgress: progress,
        })
        await writeFile(outputsFile(directory), JSON.stringify(output))
        return
      }

      if (step === 'register') {
        if (training.modelId !== null) return
        const registered = ctx.rvcModel.getTrainingModel(training.id)
        if (registered) {
          store.setModel(training.id, registered.id)
          await store.clearWork(training.id)
          return
        }
        const output = JSON.parse(await readFile(outputsFile(directory), 'utf8')) as RvcTrainingOutput
        const model = await ctx.rvcModel.registerModel(training.characterId, {
          name: training.modelName,
          weights: output.weights,
          index: output.index,
          source: 'trained',
          trainingId: training.id,
          datasetVersion: training.datasetVersion,
          params: training.params,
          pitchMedian: output.pitchMedian ?? null,
        })
        store.setModel(training.id, model.id)
        await store.clearWork(training.id)
        log(`已登记模型 ${model.id}：${model.name}`)
        return
      }

      throw new Error(`RVC 训练任务没有这一步：${step}`)
    },
  }
}
