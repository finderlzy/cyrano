// RVC 变声任务：把输入音频和模型交给 RVC 适配，在计算容器里变声，输出先写临时文件再存进记录。
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { TaskTypeDefinition } from '@cyrano/shared'
import type { RvcInferenceStore } from './store'

export interface RvcInferencePayload {
  inferenceId: number
}

export function rvcInferenceTask(ctx: Context, store: RvcInferenceStore): TaskTypeDefinition<RvcInferencePayload> {
  return {
    type: 'rvc-inference',
    async run({ payload, signal, progress, log }) {
      const record = store.get(payload.inferenceId)
      const files = store.files(payload.inferenceId)
      if (!record || !files) throw new Error(`RVC inference ${payload.inferenceId} no longer exists`)
      const model = ctx.rvcModel.getModel(record.modelId)
      const weights = ctx.rvcModel.files(record.modelId)
      if (!model || !weights) throw new Error(`RVC model ${record.modelId} no longer exists`)
      const temporaryOutput = join(store.tmpDir, `${record.id}-${Date.now()}.wav`)
      log(`模型：${model.name}，音高算法：${record.pitchMethod}，输入：${record.inputName}，变调：${record.pitchShiftAuto ? '自动' : record.pitchShift}`)
      const result = await ctx.rvc.convert({
        audio: files.input,
        weights: weights.weights,
        index: weights.index,
        pitchMethod: record.pitchMethod,
        pitchShift: record.pitchShiftAuto ? null : record.pitchShift,
        modelPitchMedian: record.modelPitchMedian,
        output: temporaryOutput,
        signal,
        onLine: log,
        onProgress: progress,
      })
      if (signal.aborted) return
      store.setPitch(record.id, result)
      await store.saveOutput(record.id, temporaryOutput)
      log(`变声完成，输入时长 ${record.duration.toFixed(3)} 秒`)
    },
  }
}
