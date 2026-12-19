// 推理任务的执行：从记录里取出当时的选择，向 GSV 模型插件要文件，交给 GSV 适配插件合成，存下音频。
// 要不要先拉起 GSV、要不要换模型，都由 GSV 适配插件判断。
import { statSync } from 'node:fs'
import type { Context } from 'cordis'
import { detectSynthesisLanguage, ErrorCodes, type ReferenceFile, type TaskTypeDefinition } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { ParamRegistry } from './params'
import type { InferenceStore } from './store'

/** 推理任务交给任务队列的参数：只存记录编号，其余每次从记录里读，重启后也能接着做。 */
export interface InferencePayload {
  inferenceId: number
}

/** 参考音频的文件还在不在。不在就由推理自己报错，而不是把 GSV 的原始报错透出去。 */
export function checkReferenceFile(reference: ReferenceFile): void {
  let ok = false
  try {
    ok = statSync(reference.path).isFile()
  } catch {
    ok = false
  }
  if (!ok) {
    throw new AppError(422, ErrorCodes.referenceFileMissing, '参考音频的文件已经不在了，请重新登记这条参考音频', {
      referenceId: reference.id,
    })
  }
}

export function synthesisTask(
  ctx: Context,
  store: InferenceStore,
  registry: ParamRegistry,
): TaskTypeDefinition<InferencePayload> {
  return {
    type: 'inference',
    async run({ payload, signal, log }) {
      const record = store.get(payload.inferenceId)
      if (!record) throw AppError.notFound('推理记录不存在', ErrorCodes.inferenceNotFound)
      // 排队期间用到的东西都被任务占着，删不掉；文件却可能在磁盘上被挪走，所以开工前再查一次。
      const reference = ctx.gsvModel.getReference(record.referenceId)
      if (!reference) throw AppError.notFound('参考音频不存在', ErrorCodes.referenceNotFound)
      checkReferenceFile(reference)
      const model = ctx.gsvModel.getModel(record.modelId)
      if (!model) throw AppError.notFound('模型不存在', ErrorCodes.modelNotFound)

      const options = registry.apply(record.params)
      log(`模型：${model.name}（${model.version}），参考音频：${reference.id}，调参：${JSON.stringify(options)}`)
      const result = await ctx.gsv.synthesize({
        model: { gptPath: model.gptPath, sovitsPath: model.sovitsPath, label: model.name },
        text: record.text,
        // 合成语言只看这次要合成的文本，不让用户选；参考音频的语言仍然用登记时的那份。
        textLang: detectSynthesisLanguage(record.text),
        refAudioPath: reference.path,
        promptText: reference.text,
        promptLang: reference.language,
        options,
      })
      // 合成途中被取消：GSV 那边停不下来，只能等它做完，但结果不要。
      if (signal.aborted) return
      await store.saveAudio(record.id, result.audio)
      log(`合成完成：${result.audio.length} 字节`)
    },
  }
}
