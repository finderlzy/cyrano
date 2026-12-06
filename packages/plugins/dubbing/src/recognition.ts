// 识别生成台词的任务：抽出音轨 → 台词来源从音轨识别出每句的时间和文字 → 整表写成台词表。
// 抽出的音轨留在工程目录里，重试时不再抽；识别整表替换，重试也不会留下半截台词。
import {
  ErrorCodes,
  type Language,
  type TaskTypeDefinition,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { MediaTools } from '@cyrano/server-util/media'
import type { LineSourceRegistry } from './registry'
import type { DubbingStore } from './store'
import { ensureTrack } from './track'

export interface RecognizePayload {
  dubbingId: number
  source: string
}

export const recognizeSteps = [
  { id: 'extract', name: '抽出音轨' },
  { id: 'recognize', name: '识别台词' },
]

export function recognizeTask(
  store: DubbingStore,
  sources: LineSourceRegistry,
  media: MediaTools,
  languageOf: (characterId: number) => Language | undefined,
): TaskTypeDefinition<RecognizePayload> {
  return {
    type: 'dubbing-recognize',
    async run({ payload, step, signal, progress, log }) {
      const project = store.findProject(payload.dubbingId)
      if (!project) throw AppError.notFound('配音工程不存在', ErrorCodes.dubbingNotFound)

      if (step === 'extract') {
        await ensureTrack(store, media, project, { signal, progress, log })
        return
      }

      const provider = sources.get(payload.source)
      if (!provider?.recognize) {
        throw new AppError(422, ErrorCodes.dubbingLineSourceUnknown, `台词来源 ${payload.source} 没有启用，或者不能从音轨识别`, {
          source: payload.source,
        })
      }
      const result = await provider.recognize({
        dubbing: { id: project.id, characterId: project.character_id, language: languageOf(project.character_id) ?? 'zh' },
        audio: store.trackPath(project.id),
        signal,
        progress: (fraction) => progress(Math.min(1, Math.max(0, fraction))),
        log,
      })
      if (signal.aborted) return
      // 时间超出视频的截到视频末尾；截完没有长度的丢掉。
      const lines = result.lines
        .map((line) => ({ ...line, end: Math.min(line.end, project.duration), text: line.text.trim() }))
        .filter((line) => line.text && line.end - line.start > 0.0005)
        .sort((a, b) => a.start - b.start)
      if (!lines.length) {
        throw new AppError(422, ErrorCodes.dubbingNothingRecognized, '没有从音轨里识别出台词', { skipped: result.skipped })
      }
      await store.replaceLines(project, lines, result.skipped + (result.lines.length - lines.length))
      progress(1)
      log(`识别出 ${lines.length} 句`)
    },
  }
}
