// 识别生成台词：登记成配音插件的一个台词来源。
// 识别本身由语音识别插件经计算端完成，这里只把音轨交给它、把分句换成台词；没有自己的接口。
import type { Context } from 'cordis'

export const plugin = {
  name: 'dubbing-asr',
  inject: ['dubbing', 'asr'],
  apply(ctx: Context): void {
    ctx.dubbing.registerLineSource({
      id: 'asr',
      title: '识别生成',
      description: '从视频的音轨识别出每句的时间和文字，生成台词表。',
      input: 'audio',
      extensions: [],
      async recognize(context) {
        const segments = await ctx.asr.transcribe({
          audio: context.audio,
          language: context.dubbing.language,
          signal: context.signal,
          onLine: context.log,
          onProgress: context.progress,
        })
        return { lines: segments, skipped: 0 }
      },
    })
  },
}
