// 配音生成任务：一个工程待合成的句子放进一个任务，声音来源只调一次。
// 每句合成完立刻存回宿主，并记进任务（键 done）；取消或失败后已合成的句子保留，重试时只补任务里还没做完的。
// 句子“合成中”由任务参数和这些记录推出（见 state.ts），不另存状态；强制重新生成（force）写在参数里。
// 整条音轨变声的来源（变声配音）同样只调一次：它自己决定要不要重新变整条音轨，再把各句切出来存。
import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ErrorCodes,
  type DubbingKind,
  type Language,
  type TaskTypeDefinition,
  type VoiceSynthesisContext,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import { audioBufferDuration, type MediaTools } from '@cyrano/server-util/media'
import type { VoiceSourceRegistry } from './registry'
import { linesToSynthesize, type SynthesisNotes } from './state'
import type { DubbingStore } from './store'
import { ensureTrack } from './track'

export interface SynthesisPayload {
  dubbingId: number
  lineIds: number[]
  /** 强制重新生成：已经就绪的句子也重做。旧版本发起的任务没有这一项，按 false。 */
  force?: boolean
}

export const synthesisSteps = [{ id: 'synthesize', name: '逐句合成' }]

export function synthesisTask(
  store: DubbingStore,
  sources: VoiceSourceRegistry,
  media: MediaTools,
): TaskTypeDefinition<SynthesisPayload> {
  return {
    type: 'dubbing',
    async run({ payload, signal, progress, count, log, note, notes }) {
      const project = store.findProject(payload.dubbingId)
      if (!project) throw AppError.notFound('配音工程不存在', ErrorCodes.dubbingNotFound)
      // 这个任务做完了哪些句子（重试时保留），这次失败了哪些（每次开跑清空）。
      const recorded = notes() as SynthesisNotes
      const done = [...(recorded.done ?? [])]
      const failedIds: number[] = []
      note('failed', failedIds)
      // 不看任务算出的状态：这个任务自己的句子此时都显示为合成中，要看的是它们本身是否已经就绪。
      const all = store.allLines(project, { ignoreTasks: true })
      const ready = new Set(all.filter((line) => line.state === 'ready').map((line) => line.id))
      const wanted = new Set(linesToSynthesize(payload, done, ready))
      const lines = all.filter((line) => wanted.has(line.id) && line.voice !== 'silent')
      // 重试时这次要做的句子上次的出错原因清掉。
      store.clearLineErrors(lines.map((line) => line.id))
      if (!lines.length) {
        log('没有需要补合成的句子')
        return
      }

      // 一批里可以有几种声音来源（变声和 TTS 混着）：按来源分组，每种只调一次，先后做。
      const groups = new Map<string, typeof lines>()
      for (const line of lines) {
        if (line.voiceSource === null) {
          throw AppError.conflict('有句子没有可用的声音来源', ErrorCodes.dubbingVoiceSourceUnavailable, { source: null })
        }
        groups.set(line.voiceSource, [...(groups.get(line.voiceSource) ?? []), line])
      }
      for (const sourceId of groups.keys()) {
        if (!sources.get(sourceId)) {
          throw AppError.conflict(`声音来源 ${sourceId} 没有启用`, ErrorCodes.dubbingVoiceSourceUnavailable, { source: sourceId })
        }
      }

      const handled = new Set<number>()
      let saved = 0
      let failed = 0
      // 第一句失败的原因，整批都失败时写进任务的错误，界面据此说明白。
      let firstReason: string | null = null
      // 进度只增不减：整条音轨变声先报变声的进度，之后按句数接着报。
      let reported = 0
      const emit = (fraction: number) => {
        const value = Math.min(1, Math.max(0, fraction))
        if (value <= reported) return
        reported = value
        progress(value)
      }
      // 已完成几句/共几句：合成好和出错的都算已完成。
      const report = () => {
        count(saved + failed, lines.length)
        emit((saved + failed) / lines.length)
      }
      count(0, lines.length)
      const conversion = store.conversionSettings(project)
      const tmpDir = join(store.tmp, `task-${randomUUID()}`)
      let trackPromise: Promise<string> | null = null
      // 一组之前已经做完的句数，用来把一组内部的进度折算成整批的进度。
      let before = 0

      try {
        await mkdir(tmpDir, { recursive: true })
        for (const [sourceId, group] of groups) {
          const provider = sources.get(sourceId)!
          const context: VoiceSynthesisContext = {
            dubbing: {
              id: project.id,
              characterId: project.character_id,
              kind: project.kind as DubbingKind,
              language: project.language as Language,
              speed: project.speed,
              conversion,
            },
            tmpDir,
            lines: group.map((line) => ({
              id: line.id,
              characterId: project.character_id,
              index: line.index,
              text: line.text,
              start: line.start,
              end: line.end,
              modelId: line.effectiveModelId,
              referenceId: line.effectiveReferenceId,
            })),
            force: payload.force === true,
            signal,
            progress: (fraction) => emit((before + fraction * group.length) / lines.length),
            log,
            async save(lineId, audio, snapshot) {
              const found = store.findLine(lineId)
              if (!found) return
              const duration = audioBufferDuration(audio)
              if (duration === null || duration <= 0) {
                throw new AppError(502, ErrorCodes.taskFailed, `第 ${found.row.idx + 1} 句合成出的音频读不出时长`, {
                  lineId,
                })
              }
              await store.saveLineAudio(found.row, audio, duration, { ...snapshot, track: provider.scope === 'track' })
              done.push(lineId)
              note('done', done)
              handled.add(lineId)
              saved += 1
              report()
            },
            fail(lineId, message) {
              const found = store.findLine(lineId)
              if (found) store.failLine(found.row, message)
              failedIds.push(lineId)
              note('failed', failedIds)
              handled.add(lineId)
              failed += 1
              firstReason ??= message
              log(`第 ${(found?.row.idx ?? 0) + 1} 句失败：${message}`)
              report()
            },
            track() {
              trackPromise ??= ensureTrack(store, media, project, { signal, progress: (fraction) => emit(fraction * 0.05), log })
              return trackPromise
            },
            saveConverted: (file, result) => store.saveConverted(project.id, file, result, conversion.revision),
          }
          await provider.synthesize(context)
          if (signal.aborted) return
          before += group.length
        }
      } catch (error) {
        if (signal.aborted) return
        throw error
      } finally {
        await rm(tmpDir, { recursive: true, force: true })
      }
      // 来源没有交代的句子按失败记，免得界面一直显示合成中。
      for (const line of lines) {
        if (!handled.has(line.id)) {
          failed += 1
          const found = store.findLine(line.id)
          if (found) store.failLine(found.row, '声音来源没有返回这一句的结果')
          failedIds.push(line.id)
        }
      }
      note('failed', failedIds)
      report()
      if (saved === 0) {
        throw new AppError(500, ErrorCodes.taskFailed, '这一批句子都没有合成成功', {
          count: lines.length,
          failed,
          reason: firstReason,
        })
      }
      log(`合成完成：${saved} 句成功，${failed} 句失败`)
    },
  }
}
