// 视频的音轨：16 kHz 单声道 WAV，识别和变声都用它。
// 抽一次就留在工程目录里，之后直接用；写入先落临时文件再改名，抽到一半停下不会留下坏文件。
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ErrorCodes } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { MediaTools } from '@cyrano/server-util/media'
import { runFfmpeg } from './media'
import { trackArgs } from './mix'
import type { DubbingRow, DubbingStore } from './store'

export interface TrackOptions {
  signal: AbortSignal
  progress(fraction: number): void
  log(line: string): void
}

/** 返回宿主上的音轨路径；还没抽过就现抽。视频没有声音抛 422。 */
export async function ensureTrack(
  store: DubbingStore,
  media: MediaTools,
  project: DubbingRow,
  options: TrackOptions,
): Promise<string> {
  const target = store.trackPath(project.id)
  if (existsSync(target)) return target
  if (project.has_audio !== 1) {
    throw new AppError(422, ErrorCodes.dubbingVideoInvalid, '这个视频没有声音，抽不出音轨', { name: project.video_name })
  }
  await mkdir(store.tmp, { recursive: true })
  const temporary = join(store.tmp, `track-${randomUUID()}.wav`)
  try {
    await runFfmpeg(media, trackArgs({ video: store.videoPath(project.id), output: temporary }), {
      signal: options.signal,
      duration: project.duration,
      progress: options.progress,
      log: options.log,
    })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
  return target
}
