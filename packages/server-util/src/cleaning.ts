// 清洗步骤共用的做法：经计算端在清洗环境里跑步骤插件自带的脚本。
// 上一步的产出传进临时工作目录的 in/，脚本目录传进 code/，脚本把结果写进 out/，跑完取回到这一步的产出目录。
// 参数里只写占位符，交给脚本的都是计算容器那一侧的路径。
// 一次处理多份素材时（runCleaningScriptMany），各份放进 in/<素材编号>/，脚本只起一次、模型只加载一次。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ErrorCodes,
  type ComputeService,
  type ComputeWorkspace,
  type PreprocessStepBatchContext,
  type PreprocessStepContext,
  type PreprocessStepItem,
} from '@cyrano/shared'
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

// 一次放进计算端的素材最多这么大（按上一步产出的字节算）。超过就分成几批，每批起一次脚本：
// 一集 24 分钟的番剧转成 WAV 约 250 MB，84 集一次全传要几十 GB，输入输出一起占在计算端的磁盘上；
// 分批后每批多花的只是一次加载模型，几秒钟。
const BATCH_MAX_BYTES = 2 * 1024 * 1024 * 1024

function dirBytes(dir: string): number {
  return walkFiles(dir)
    .filter((file) => !relative(dir, file).split('/').some((part) => part.startsWith('.')))
    .reduce((sum, file) => sum + statSync(file).size, 0)
}

/** 按大小把素材分批，保持原来的先后；一份本身超过上限就自成一批。 */
export function chunkItems<T>(items: T[], sizeOf: (item: T) => number, maxBytes: number): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let bytes = 0
  for (const item of items) {
    const size = sizeOf(item)
    if (current.length && bytes + size > maxBytes) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += size
  }
  if (current.length) chunks.push(current)
  return chunks
}

export interface CleaningScriptManyOptions {
  /** 一批最多多少字节，默认 2 GB；测试用它造出分批。 */
  maxBytes?: number
}

/**
 * 一次处理多份素材：给步骤插件的 runMany 用。
 * 每批素材各放进 in/<素材编号>/，脚本只起一次，把结果写进 out/<素材编号>/，
 * 开始一份时输出一行 “start 编号”，做完一份输出一行 “done 编号”。
 * 脚本跑完（成功或出错）后，报过做完的那些取回并交给流水线放到位；出错时错误里带上正在做的那份素材编号。
 * script 里的 fetch 和 skipOutput 在这里不用。
 */
export async function runCleaningScriptMany(
  compute: ComputeService,
  batch: PreprocessStepBatchContext,
  script: CleaningScript,
  options: CleaningScriptManyOptions = {},
): Promise<void> {
  const chunks = chunkItems(batch.items, (item) => dirBytes(item.input), options.maxBytes ?? BATCH_MAX_BYTES)
  const total = batch.items.length
  let before = 0
  for (const [index, chunk] of chunks.entries()) {
    if (batch.signal.aborted) return
    if (chunks.length > 1) batch.log(`${script.title}：第 ${index + 1}/${chunks.length} 批，${chunk.length} 份素材`)
    await runChunk(compute, batch, script, chunk, before, (fraction) => batch.progress((before + fraction * chunk.length) / total))
    before += chunk.length
  }
}

async function runChunk(
  compute: ComputeService,
  batch: PreprocessStepBatchContext,
  script: CleaningScript,
  chunk: PreprocessStepItem[],
  before: number,
  progress: (fraction: number) => void,
): Promise<void> {
  const total = batch.items.length
  const byId = new Map(chunk.map((item) => [String(item.materialId), item]))
  // finished 是报了做完、还没取回的；reported 是报过做完的全部。
  const finished: PreprocessStepItem[] = []
  const reported = new Set<number>()
  let current: PreprocessStepItem | undefined
  await compute.withWorkspace(async (ws) => {
    for (const item of chunk) {
      await uploadAudioDir(ws, `in/${item.materialId}`, item.input, {
        signal: batch.signal,
        log: (line) => batch.log(line),
        exclude: (path) => path.split('/').some((part) => part.startsWith('.')),
      })
      await ws.write(`out/${item.materialId}/.keep`, '')
    }
    await ws.uploadDir('code', script.scripts, { exclude: (path) => path.includes('__pycache__') })

    // 取回报过做完的素材，交给流水线放到位。跑完再取：脚本还在跑时不和它抢计算端。
    // 某一份放不到位（例如切片对静音一段也切不出来）不耽误别的，都放完再报第一个错，错误里带上是哪份。
    const collect = async () => {
      let failed: unknown
      for (const item of finished.splice(0)) {
        try {
          await ws.downloadDir(`out/${item.materialId}`, item.output)
          await rm(join(item.output, '.keep'), { force: true })
          await batch.done(item.materialId)
        } catch (error) {
          failed ??=
            error instanceof AppError
              ? new AppError(error.status, error.code, error.message, { ...error.details, materialId: item.materialId })
              : error
        }
      }
      if (failed) throw failed
    }

    let result
    try {
      result = await ws.run({
        environment: 'clean',
        script: { path: `code/${script.entry}` },
        args: script.args,
        models: script.models,
        signal: batch.signal,
        onLine: (line) => {
          const mark = /^(start|done) (\d+)$/.exec(line.trim())
          const item = mark ? byId.get(mark[2]!) : undefined
          if (!mark || !item) return batch.log(line)
          if (mark[1] === 'done') {
            if (reported.has(item.materialId)) return
            reported.add(item.materialId)
            finished.push(item)
            if (current === item) current = undefined
            return
          }
          current = item
          const order = before + chunk.indexOf(item) + 1
          batch.log(`${script.title}：${item.name}（第 ${order}/${total} 份）`)
        },
        onProgress: progress,
      })
    } catch (error) {
      // 被取消也把做完的那些留下，继续时不用重做。
      await collect().catch(() => undefined)
      throw error
    }
    if (result.code !== 0) {
      // 脚本的错比放不到位的错要紧：先把做完的放好，报脚本的错。
      await collect().catch(() => undefined)
      throw new AppError(500, ErrorCodes.preprocessFailed, `“${script.title}”这一步的脚本运行失败`, {
        script: script.entry,
        exitCode: result.code,
        stdout: result.stdout.slice(-4000),
        stderr: result.stderr.slice(-4000),
        ...(current ? { materialId: current.materialId } : {}),
      })
    }
    // 脚本跑成功了，没报做完的也算做完，一并取回。
    finished.push(...chunk.filter((item) => !reported.has(item.materialId)))
    await collect()
  })
}
