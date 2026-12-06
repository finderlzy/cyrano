// RVC 变声：登记成配音插件的一个声音来源（整条音轨变声的那一类）。
// 视频的音轨只发给 RVC 一次，变完与原声等长；各句的声音从变好的整条音轨上按台词时间切出来，
// 所以每句天然对齐。变好的整条音轨留在工程里，某句换成别的声音再换回来，只切不重变。
// 模型和变调是工程的设置，不是每句的选择；没有自己的接口。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from 'cordis'
import {
  type VoiceCheckLine,
  type VoiceSourceProvider,
  type VoiceSynthesisContext,
} from '@cyrano/shared'
import { sliceWavFile } from '@cyrano/server-util/media'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const plugin = {
  name: 'dubbing-rvc',
  inject: ['dubbing', 'rvc', 'rvcModel', 'character'],
  apply(ctx: Context): void {
    // 变声只看工程的设置：line.modelId 是工程选的变声模型，不看文字。
    const check = (line: VoiceCheckLine): string | null => {
      if (line.modelId === null) return '还没有选择变声模型'
      const model = ctx.rvcModel.getModel(line.modelId)
      if (!model) return '变声模型已经不在了，换一个模型'
      if (model.characterId !== line.characterId) return '这个变声模型不属于工程引用的角色'
      const files = ctx.rvcModel.files(model.id)
      if (!files || !existsSync(files.weights) || (files.index !== null && !existsSync(files.index))) {
        return '变声模型的文件不在了'
      }
      return null
    }

    const provider: VoiceSourceProvider = {
      id: 'rvc',
      title: 'RVC 变声',
      description: '用角色的 RVC 模型把自己的声音变成角色的声音：整条音轨变一次，按句切开。',
      scope: 'track',
      check,
      // 有变声模型才能整条音轨变声；新建配音据此判断变声材料现在能不能用。
      ready(characterId) {
        return ctx.rvcModel.listModels(characterId).length > 0
      },
      // 角色的默认变声模型；没有默认就用最新的（列表里新的在前）。
      defaults(characterId) {
        const models = ctx.rvcModel.listModels(characterId)
        const model = models.find((item) => item.isDefault) ?? models[0]
        return { modelId: model?.id ?? null, referenceId: null }
      },
      async synthesize(context: VoiceSynthesisContext): Promise<void> {
        const settings = context.dubbing.conversion
        const model = settings.modelId === null ? undefined : ctx.rvcModel.getModel(settings.modelId)
        const files = model ? ctx.rvcModel.files(model.id) : undefined
        if (!model || !files) {
          for (const line of context.lines) context.fail(line.id, check(line) ?? '变声模型不可用')
          return
        }

        let converted = settings.convertedTrack
        if (!converted) {
          const track = await context.track()
          if (context.signal.aborted) return
          context.log(`整条音轨变声：模型 ${model.name}，变调 ${settings.pitchShift ?? '自动'}`)
          const output = join(context.tmpDir, 'converted.wav')
          const result = await ctx.rvc.convert({
            audio: track,
            weights: files.weights,
            index: files.index,
            pitchMethod: 'rmvpe',
            pitchShift: settings.pitchShift,
            modelPitchMedian: model.pitchMedian,
            output,
            signal: context.signal,
            onLine: context.log,
            // 前一小段留给抽音轨，变声占到 0.95，剩下的是按句切开。
            onProgress: (fraction) => context.progress(0.05 + fraction * 0.9),
          })
          if (context.signal.aborted) return
          converted = await context.saveConverted(output, {
            pitchShift: result.pitchShift,
            suggestedPitchShift: result.suggestedPitchShift,
            inputPitchMedian: result.inputPitchMedian,
            modelPitchMedian: model.pitchMedian,
          })
        }

        for (const [index, line] of context.lines.entries()) {
          if (context.signal.aborted) return
          try {
            const audio = await sliceWavFile(converted, line.start, line.end)
            await context.save(line.id, audio, {
              source: 'rvc',
              text: line.text,
              modelId: model.id,
              referenceId: settings.revision,
            })
            context.log(`第 ${index + 1}/${context.lines.length} 句切好`)
          } catch (error) {
            context.fail(line.id, messageOf(error))
          }
        }
      },
    }
    ctx.dubbing.registerVoiceSource(provider)
  },
}
