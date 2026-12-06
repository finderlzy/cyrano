// 宿主一侧的 ffmpeg：混音和导出用它，不用显卡，不进计算容器。
// 一次处理拼一条命令；ffmpeg 的进度输出转成任务的进度。
import { ErrorCodes } from '@cyrano/shared'
import { buildChildEnv, ProcessError, runManaged } from '@cyrano/server-util/process'
import type { MediaTools } from '@cyrano/server-util/media'
import { AppError } from '@cyrano/server-util'
import { ffmpegProgress } from './mix'

export interface FfmpegOptions {
  signal: AbortSignal
  /** 输出应该有多长，用来算进度。 */
  duration: number
  progress(fraction: number): void
  log(line: string): void
}

/** 跑一次 ffmpeg。非零退出抛 500，把最后一段报错留在 details 里。 */
export async function runFfmpeg(tools: MediaTools, args: string[], options: FfmpegOptions): Promise<void> {
  let last = 0
  const result = await runManaged(tools.ffmpeg, args, {
    env: buildChildEnv(process.env, process.env.PATH ?? ''),
    allowFailure: true,
    signal: options.signal,
    onLine(line) {
      const fraction = ffmpegProgress(line, options.duration)
      if (fraction !== null) {
        if (fraction > last) {
          last = fraction
          options.progress(fraction)
        }
        return
      }
      // -progress 的其他几行只是状态，不写进任务日志。
      if (/^(progress|frame|fps|bitrate|total_size|out_time|dup_frames|drop_frames|speed)=/.test(line)) return
      options.log(line)
    },
  })
  if (options.signal.aborted) throw new ProcessError('cancelled', '已中止')
  if (result.code !== 0) {
    throw new AppError(500, ErrorCodes.commandFailed, 'ffmpeg 处理失败', {
      exitCode: result.code,
      stderr: result.stderr.slice(-4000),
    })
  }
}
