// 混音参数：配音音轨、成片、预听都只拼一次 ffmpeg 命令。
// 几百句一起混，不逐句起进程；统一成 48 kHz 双声道，句子首尾各加十毫秒淡入淡出，避免爆音。

export const MIX_SAMPLE_RATE = 48000
export const MIX_CHANNELS = 2

export interface MixLine {
  /** 从视频开头算的秒数。 */
  start: number
  /** 秒。 */
  duration: number
  /** 宿主上的音频文件。 */
  file: string
}

export interface DubTrackOptions {
  /** 视频时长，秒。 */
  duration: number
  lines: MixLine[]
  output: string
}

function filterLine(input: number, line: MixLine, label: string): string {
  const parts = [
    `[${input}:a]aresample=${MIX_SAMPLE_RATE}`,
    `aformat=sample_fmts=fltp:channel_layouts=stereo`,
  ]
  // 很短的句子不加淡入淡出，否则会被淡没了。
  if (line.duration > 0.02) {
    const fadeOut = Math.max(0, line.duration - 0.01).toFixed(3)
    parts.push('afade=t=in:st=0:d=0.01', `afade=t=out:st=${fadeOut}:d=0.01`)
  }
  parts.push(`adelay=${Math.max(0, Math.round(line.start * 1000))}:all=1`)
  return `${parts.join(',')}[${label}]`
}

function baseFilter(label: string, duration: number): string {
  return `[0:a]atrim=duration=${duration.toFixed(3)},asetpts=N/SR/TB[${label}]`
}

function mixFilter(inputs: number, labels: string[], out: string): string {
  const all = labels.map((label) => `[${label}]`).join('')
  return `${all}amix=inputs=${inputs}:duration=first:normalize=0:dropout_transition=0[${out}]`
}

/** 配音音轨：一条和视频等长的 wav，没配音的地方是静音。 */
export function dubTrackArgs(options: DubTrackOptions): string[] {
  const duration = Math.max(0, options.duration)
  const args = [
    '-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1', '-nostats',
    '-f', 'lavfi', '-t', duration.toFixed(3), '-i', `anullsrc=r=${MIX_SAMPLE_RATE}:cl=stereo`,
  ]
  for (const line of options.lines) args.push('-i', line.file)

  const labels = ['base']
  const filters = [baseFilter('base', duration)]
  for (const [index, line] of options.lines.entries()) {
    const label = `line${index}`
    filters.push(filterLine(index + 1, line, label))
    labels.push(label)
  }
  if (options.lines.length) filters.push(mixFilter(options.lines.length + 1, labels, 'out'))
  args.push('-filter_complex', filters.join(';'), '-map', options.lines.length ? '[out]' : '[base]')
  args.push('-c:a', 'pcm_s16le', '-ar', String(MIX_SAMPLE_RATE), '-ac', String(MIX_CHANNELS), options.output)
  return args
}

export interface VideoMixOptions {
  video: string
  dubTrack: string
  /** 视频时长，秒。 */
  duration: number
  /** 原视频有没有音轨。 */
  hasAudio: boolean
  /** 原音轨音量，0 到 2。 */
  originalVolume: number
  output: string
}

/** 成片：画面直接复制，配音和原音轨混在一起。 */
export function videoMixArgs(options: VideoMixOptions): string[] {
  const duration = Math.max(0, options.duration).toFixed(3)
  const args = [
    '-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1', '-nostats',
    '-i', options.video, '-i', options.dubTrack,
  ]
  if (options.hasAudio) {
    const filter = [
      `[0:a]aresample=${MIX_SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${options.originalVolume.toFixed(3)}[orig]`,
      `[1:a]aresample=${MIX_SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo[dub]`,
      mixFilter(2, ['orig', 'dub'], 'out'),
    ].join(';')
    args.push('-filter_complex', filter, '-map', '0:v:0', '-map', '[out]')
  } else {
    args.push('-map', '0:v:0', '-map', '1:a:0')
  }
  args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', duration, options.output)
  return args
}

export interface PreviewOptions {
  video: string
  lines: MixLine[]
  /** 从视频的第几秒开始。 */
  from: number
  /** 混多少秒。 */
  seconds: number
  /** 视频时长，秒。 */
  duration: number
  hasAudio: boolean
  output: string
}

/** 预听：从某个时间点开始，把原音轨和已有的配音混一小段。 */
export function previewArgs(options: PreviewOptions): string[] {
  const from = Math.max(0, options.from)
  const seconds = Math.min(Math.max(0.1, options.seconds), Math.max(0.1, options.duration - from))
  const args = ['-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1', '-nostats']
  let lineInput = 1
  if (options.hasAudio) {
    args.push('-ss', from.toFixed(3), '-t', seconds.toFixed(3), '-i', options.video)
  } else {
    args.push('-f', 'lavfi', '-t', seconds.toFixed(3), '-i', `anullsrc=r=${MIX_SAMPLE_RATE}:cl=stereo`)
  }
  for (const line of options.lines) args.push('-i', line.file)

  const filters = [
    options.hasAudio
      ? `[0:a]aresample=${MIX_SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=duration=${seconds.toFixed(3)},asetpts=N/SR/TB[base]`
      : `[0:a]atrim=duration=${seconds.toFixed(3)},asetpts=N/SR/TB[base]`,
  ]
  const labels = ['base']
  for (const [index, line] of options.lines.entries()) {
    const offset = line.start - from
    const parts = [`[${lineInput}:a]aresample=${MIX_SAMPLE_RATE}`, 'aformat=sample_fmts=fltp:channel_layouts=stereo']
    if (offset < 0) {
      // 这一句在开始点之前就响了：从中间接上。
      parts.push(`atrim=start=${(-offset).toFixed(3)},asetpts=PTS-STARTPTS`)
    } else {
      parts.push(`adelay=${Math.round(offset * 1000)}:all=1`)
    }
    const label = `line${index}`
    filters.push(`${parts.join(',')}[${label}]`)
    labels.push(label)
    lineInput += 1
  }
  filters.push(mixFilter(labels.length, labels, 'out'))
  args.push('-filter_complex', filters.join(';'), '-map', '[out]')
  args.push('-c:a', 'pcm_s16le', '-ar', String(MIX_SAMPLE_RATE), '-ac', String(MIX_CHANNELS), options.output)
  return args
}

/** 从 ffmpeg 的 -progress 输出里读出这一小段的进度；不认识的行走日志。 */
export function ffmpegProgress(line: string, duration: number): number | null {
  const text = line.trim()
  const micro = /^out_time_(?:us|ms)=(\d+)$/.exec(text)
  if (micro && duration > 0) return Math.min(1, Number(micro[1]) / 1_000_000 / duration)
  const clock = /^out_time=(\d+):(\d{2}):(\d{2})\.(\d+)$/.exec(text)
  if (clock && duration > 0) {
    const seconds = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]) + Number(`0.${clock[4]}`)
    return Math.min(1, seconds / duration)
  }
  return null
}

export interface TrackArgsOptions {
  video: string
  output: string
}

/** 抽音轨：16 kHz 单声道 16 位 WAV，识别和变声都按这个格式读。 */
export function trackArgs(options: TrackArgsOptions): string[] {
  return [
    '-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1', '-nostats',
    '-i', options.video, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', options.output,
  ]
}
