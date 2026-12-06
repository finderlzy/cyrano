// GSV 逐句合成：登记成配音插件的一个声音来源。
// 一批句子只调一次 synthesize，ctx.gsv 在这批里只拉起一次推理服务；换模型只切换权重，不重启服务。
import { existsSync } from 'node:fs'
import type { Context } from 'cordis'
import {
  ErrorCodes,
  type VoiceCheckLine,
  type VoiceSourceProvider,
  type VoiceSynthesisContext,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'

// 一句合成失败写进这一句的原因：推理服务回了原因的带上，界面据此认出显存不够这类常见情况。
function messageOf(error: unknown): string {
  if (error instanceof AppError && error.code === ErrorCodes.gsvRequestFailed) {
    const response = error.details.response
    const detail =
      typeof response === 'object' && response !== null
        ? [(response as Record<string, unknown>).message, (response as Record<string, unknown>).Exception]
            .filter((item): item is string => typeof item === 'string')
            .join('，')
        : typeof response === 'string'
          ? response
          : ''
    return detail ? `${error.message}：${detail}` : error.message
  }
  return error instanceof Error ? error.message : String(error)
}

export const plugin = {
  name: 'dubbing-gsv',
  inject: ['dubbing', 'gsv', 'gsvModel', 'character'],
  apply(ctx: Context): void {
    const check = (line: VoiceCheckLine): string | null => {
      if (!line.text.trim()) return '这句没有文字，不能合成'
      if (line.modelId === null) return '还没有选择模型'
      const model = ctx.gsvModel.getModel(line.modelId)
      if (!model) return '模型已经不在了，换一个模型或清空这一句的选择'
      if (model.characterId !== line.characterId) return '这个模型不属于工程引用的角色'
      if (!existsSync(model.gptPath) || !existsSync(model.sovitsPath)) return '模型的权重文件不在了'
      if (line.referenceId === null) return '还没有选择参考音频'
      const reference = ctx.gsvModel.getReference(line.referenceId)
      if (!reference) return '参考音频已经不在了，换一条或清空这一句的选择'
      if (reference.characterId !== line.characterId) return '这条参考音频不属于工程引用的角色'
      if (!existsSync(reference.path)) return '参考音频的文件不在了'
      return null
    }

    const provider: VoiceSourceProvider = {
      id: 'gsv',
      title: 'GSV 合成',
      description: '用角色的 GSV 模型和参考音频逐句合成；一批只启动一次推理服务。',
      check,
      // 有模型和参考音频才能逐句合成；新建配音据此判断这几种材料现在能不能用。
      ready(characterId) {
        return ctx.gsvModel.listModels(characterId).length > 0 && ctx.gsvModel.listReferences(characterId).length > 0
      },
      // 角色的默认模型；没有默认就用最新的。参考音频用最新的。
      defaults(characterId) {
        const models = ctx.gsvModel.listModels(characterId)
        const model = models.find((item) => item.isDefault) ?? models[models.length - 1]
        const references = ctx.gsvModel.listReferences(characterId)
        return { modelId: model?.id ?? null, referenceId: references[references.length - 1]?.id ?? null }
      },
      async synthesize(context: VoiceSynthesisContext): Promise<void> {
        const character = ctx.character.getCharacter(context.dubbing.characterId)
        for (const [index, line] of context.lines.entries()) {
          if (context.signal.aborted) return
          const reason = check(line)
          if (reason) {
            context.fail(line.id, reason)
            continue
          }
          const model = ctx.gsvModel.getModel(line.modelId!)!
          const reference = ctx.gsvModel.getReference(line.referenceId!)!
          try {
            const audio = await ctx.gsv.synthesize({
              model: { gptPath: model.gptPath, sovitsPath: model.sovitsPath, label: model.name },
              text: line.text,
              textLang: context.dubbing.language ?? character?.language ?? reference.language,
              refAudioPath: reference.path,
              promptText: reference.text,
              promptLang: reference.language,
              ...(context.dubbing.speed === null ? {} : { options: { speed: context.dubbing.speed } }),
            })
            await context.save(line.id, audio.audio, {
              source: 'gsv',
              text: line.text,
              modelId: model.id,
              referenceId: reference.id,
            })
            context.log(`第 ${index + 1}/${context.lines.length} 句合成完成`)
          } catch (error) {
            if (context.signal.aborted) return
            // 环境没就绪这类错误每一句都会遇到，直接让任务失败，不要逐句记一遍。
            if (error instanceof AppError && error.code === ErrorCodes.environmentNotReady) throw error
            context.fail(line.id, messageOf(error))
          }
        }
      },
    }
    ctx.dubbing.registerVoiceSource(provider)
  },
}
