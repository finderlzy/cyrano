// 清洗步骤共用的做法：经计算端在清洗环境里跑步骤插件自带的脚本。
// 上一步的产出传进临时工作目录的 in/，脚本目录传进 code/，脚本把结果写进 out/，跑完取回到这一步的产出目录。
// 参数里只写占位符，交给脚本的都是计算容器那一侧的路径。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ErrorCodes, type ComputeService, type ComputeWorkspace, type PreprocessStepContext } from '@cyrano/shared'
import { AppError } from './index'
import { convertToFlac, defaultMediaTools, type MediaTools } from './media'
import { ProcessError } from './process'

// 小于这个大小的 WAV 原样传：压缩省下的流量不值得多起一次 ffmpeg 和还原脚本。
const COMPRESS_MIN_BYTES = 16 * 1024 * 1024
// 传一份至少这么大的文件时，才在日志里报上传进度。
const REPORT_MIN_BYTES = 32 * 1024 * 1024
const restoreScript = fileURLToPath(new URL('../scripts/restore_wav.py', import.meta.url))

export interface UploadAudioOptions {
  signal?: AbortSignal
  log?: (line: string) => void
  /** 宿主的 ffmpeg，默认用系统里的。 */
  tools?: MediaTools
  /** 大于等于这个大小的 WAV 才压缩，默认 16 MB。 */
  compressMinBytes?: number
  exclude?: (relative: string) => boolean
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const result: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) result.push(...walkFiles(full))
    else if (info.isFile()) result.push(full)
  }
  return result
}

/**
 * 把一个目录里的音频传进工作目录的 remote 下。
 * 大的 WAV 先在宿主压成 FLAC 再传（无损，约减半；远程计算端的上行很慢），传完在计算端还原成同名 WAV，
 * 所以后面的脚本看到的和直接传 WAV 完全一样。压缩失败（没装 ffmpeg 等）就原样传 WAV，不影响清洗。
 * 大文件分块传，每传完一块在日志里写一行进度。
 */
export async function uploadAudioDir(
  ws: ComputeWorkspace,
  remote: string,
  dir: string,
  options: UploadAudioOptions = {},
): Promise<void> {
  const tools = options.tools ?? defaultMediaTools()
  const minBytes = options.compressMinBytes ?? COMPRESS_MIN_BYTES
  const temp = await mkdtemp(join(tmpdir(), 'cyrano-flac-'))
  let compressed = 0
  try {
    for (const file of walkFiles(dir)) {
      const rel = relative(dir, file)
      if (options.exclude?.(rel)) continue
      let source = file
      let target = `${remote}/${rel}`
      if (rel.toLowerCase().endsWith('.wav') && statSync(file).size >= minBytes) {
        const flac = join(temp, `${compressed}.flac`)
        try {
          await convertToFlac(file, flac, tools, { signal: options.signal })
          source = flac
          target = `${remote}/${rel.slice(0, -'.wav'.length)}.flac`
          compressed += 1
        } catch (error) {
          if (options.signal?.aborted || (error instanceof ProcessError && error.code === 'cancelled')) throw error
          options.log?.(`${rel} 压缩失败，按原文件上传`)
        }
      }
      let reported = -1
      const big = statSync(source).size >= REPORT_MIN_BYTES
      await ws.upload(target, source, {
        onProgress: (fraction) => {
          const percent = Math.floor(fraction * 100)
          if (!big || percent === reported) return
          reported = percent
          options.log?.(`上传 ${rel} ${percent}%`)
        },
      })
      if (source !== file) await rm(source, { force: true })
    }
    if (!compressed) return
    await ws.upload('code/restore_wav.py', restoreScript)
    const result = await ws.run({
      environment: 'clean',
      script: { path: 'code/restore_wav.py' },
      args: [`{{workspace}}/${remote}`],
      signal: options.signal,
    })
    if (result.code !== 0) {
      throw new AppError(500, ErrorCodes.preprocessFailed, '音频上传后还原失败', {
        script: 'restore_wav.py',
        exitCode: result.code,
        stdout: result.stdout.slice(-4000),
        stderr: result.stderr.slice(-4000),
      })
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export interface CleaningScript {
  /** 步骤名，出错时显示。 */
  title: string
  /** 插件自带的脚本目录（宿主上），整个传过去，脚本能导入同目录下的代码。 */
  scripts: string
  /** 目录里要跑的脚本。 */
  entry: string
  /** 参数，用 {{workspace}}/in、{{workspace}}/out 指上一步的产出和这一步的产出。 */
  args: string[]
  /** 跑完另外取回的文件：键是工作目录里的相对路径，值是宿主上的路径。 */
  fetch?: Record<string, string>
  /** 这一步要用的模型（引用，如 clean/uvr5#separate）：缺的在跑脚本前先下载，进度写进这一步的日志。 */
  models?: string[]
  /** 不取回 out/（例如识别只出文本）。 */
  skipOutput?: boolean
}

export async function runCleaningScript(
  compute: ComputeService,
  step: PreprocessStepContext,
  script: CleaningScript,
): Promise<void> {
  await compute.withWorkspace(async (ws) => {
    await uploadAudioDir(ws, 'in', step.input, {
      signal: step.signal,
      log: (line) => step.log(line),
      exclude: (path) => path.split('/').some((part) => part.startsWith('.')),
    })
    await ws.uploadDir('code', script.scripts, { exclude: (path) => path.includes('__pycache__') })
    await ws.write('out/.keep', '')
    const result = await ws.run({
      environment: 'clean',
      script: { path: `code/${script.entry}` },
      args: script.args,
      models: script.models,
      signal: step.signal,
      onLine: (line) => step.log(line),
      onProgress: (fraction) => step.progress(fraction),
    })
    if (result.code !== 0) {
      throw new AppError(500, ErrorCodes.preprocessFailed, `“${script.title}”这一步的脚本运行失败`, {
        script: script.entry,
        exitCode: result.code,
        stdout: result.stdout.slice(-4000),
        stderr: result.stderr.slice(-4000),
      })
    }
    if (!script.skipOutput) {
      await ws.downloadDir('out', step.output)
      await rm(join(step.output, '.keep'), { force: true })
    }
    for (const [path, file] of Object.entries(script.fetch ?? {})) await ws.download(path, file)
  })
}
