// 导出任务：配音音轨 → 成片 → 字幕文件。三个文件写在工程的 exports/<编号>/ 下。
// 成片的画面直接复制，不重新编码；混音只在宿主用 ffmpeg，每类处理只起一次进程。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ErrorCodes, type TaskTypeDefinition } from '@cyrano/shared'
import type { MediaTools } from '@cyrano/server-util/media'
import { AppError } from '@cyrano/server-util'
import { toSrt } from './format'
import { runFfmpeg } from './media'
import { dubTrackArgs, videoMixArgs } from './mix'
import type { DubbingStore } from './store'

export interface ExportPayload {
  exportId: number
}

export const exportSteps = [
  { id: 'audio', name: '配音音轨' },
  { id: 'video', name: '成片' },
  { id: 'subtitle', name: '字幕' },
]

export function exportTask(store: DubbingStore, media: MediaTools): TaskTypeDefinition<ExportPayload> {
  return {
    type: 'export',
    async run({ payload, step, signal, progress, log }) {
      const row = store.findExport(payload.exportId)
      if (!row) throw AppError.notFound('导出记录不存在', ErrorCodes.dubbingExportNotFound)
      const project = store.findProject(row.dubbing_id)
      if (!project) throw AppError.notFound('配音工程不存在', ErrorCodes.dubbingNotFound)
      const work = store.exportWorkDir(row.id)
      await mkdir(work, { recursive: true })

      if (step === 'audio') {
        const lines = store.exportLines(project)
        log(`混入 ${lines.length} 句配音，视频 ${project.duration.toFixed(1)} 秒`)
        await runFfmpeg(
          media,
          dubTrackArgs({ duration: project.duration, lines, output: join(work, 'audio.wav') }),
          { signal, duration: project.duration, progress, log },
        )
        return
      }

      if (step === 'video') {
        const video = store.videoPath(project.id)
        await runFfmpeg(
          media,
          videoMixArgs({
            video,
            dubTrack: join(work, 'audio.wav'),
            duration: project.duration,
            hasAudio: project.has_audio === 1,
            originalVolume: row.original_volume,
            output: join(work, 'video.mp4'),
          }),
          { signal, duration: project.duration, progress, log },
        )
        return
      }

      if (step === 'subtitle') {
        // 字幕跟着配音走：声音比原来的字幕长，字幕就延到声音结束，不比声音先消失；声音短的不缩，留够读的时间。
        // 只看真正混进音轨的句子（和配音音轨同一份名单）：过期、静音的句子音轨里没有声音，按原时间。
        const dubbed = new Map(store.exportLines(project).map((line) => [line.id, line.start + line.duration]))
        const lines = store.allLines(project).map((line) => ({
          ...line,
          end: Math.max(line.end, dubbed.get(line.id) ?? line.end),
        }))
        await writeFile(join(work, 'subtitle.srt'), toSrt(lines))
        await store.finishExport(row.id)
        progress(1)
        log(`导出完成：${lines.length} 句字幕`)
        return
      }

      throw new Error(`导出没有这一步：${step}`)
    },
  }
}
