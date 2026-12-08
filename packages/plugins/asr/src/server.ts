// 语音识别：往数据集插件的清洗步骤扩展点登记一步，经计算端在清洗环境里识别每段音频的文本。
// 识别模型按数据集的语言选：中文用 FunASR 的 Paraformer（带断句和标点），日语用 Faster Whisper large-v3。
// 模型做进清洗环境，这里只写相对清洗环境模型目录的位置，识别时不联网。
// 音频原样搬到下一步，文本按文件名交回给数据集插件。
// 另外提供 ctx.asr 服务：识别一条音轨，按句给出时间和文字，配音生成台词用它。
import { link, copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import {
  ErrorCodes,
  type AsrSegment,
  type AsrService,
  type AsrTranscribeInput,
  type Language,
} from '@cyrano/shared'
import { AppError, pluginAsset } from '@cyrano/server-util'
import { runCleaningScript, uploadAudioDir } from '@cyrano/server-util/cleaning'

const scripts = pluginAsset('asr', 'scripts')

// 路径相对清洗环境的模型目录。
const MODELS = 'asr'
export const asrModels: Record<Language, string[]> = {
  zh: [
    '--engine', 'funasr',
    '--model', `${MODELS}/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch`,
    '--vad', `${MODELS}/speech_fsmn_vad_zh-cn-16k-common-pytorch`,
    '--punc', `${MODELS}/punc_ct-transformer_zh-cn-common-vocab272727-pytorch`,
  ],
  ja: ['--engine', 'whisper', '--model', `${MODELS}/faster-whisper-large-v3`],
}

// 识别要下载的模型：中文用 FunASR 的三个，日语用 faster-whisper。
export const asrModelRefs: Record<Language, string[]> = {
  zh: ['clean/asr#funasr'],
  ja: ['clean/asr#whisper'],
}

class AsrServiceImpl extends Service implements AsrService {
  constructor(ctx: Context) {
    super(ctx, 'asr')
  }

  async transcribe(input: AsrTranscribeInput): Promise<AsrSegment[]> {
    const compute = this.ctx.compute
    if (!compute.available('clean')) throw AppError.conflict('清洗环境尚未就绪', ErrorCodes.environmentNotReady)
    return compute.withWorkspace(async (ws) => {
      await ws.upload('in/track.wav', input.audio)
      await ws.uploadDir('code', scripts, { exclude: (path) => path.includes('__pycache__') })
      const result = await ws.run({
        environment: 'clean',
        script: { path: 'code/asr.py' },
        args: [
          '--input', '{{workspace}}/in',
          '--output', '{{workspace}}/segments.json',
          '--language', input.language,
          '--segments',
          ...asrModels[input.language],
        ],
        signal: input.signal,
        models: asrModelRefs[input.language],
        onLine: input.onLine,
        onProgress: input.onProgress,
      })
      if (result.code !== 0) {
        throw new AppError(500, ErrorCodes.preprocessFailed, '语音识别脚本运行失败', {
          script: 'asr.py',
          exitCode: result.code,
          stdout: result.stdout.slice(-4000),
          stderr: result.stderr.slice(-4000),
        })
      }
      const dir = await mkdtemp(join(tmpdir(), 'cyrano-asr-'))
      try {
        const target = join(dir, 'segments.json')
        await ws.download('segments.json', target)
        const all = JSON.parse(await readFile(target, 'utf8')) as Record<string, AsrSegment[]>
        return (all['track.wav'] ?? [])
          .filter((segment) => segment.text.trim() && segment.end > segment.start)
          .map((segment) => ({ start: segment.start, end: segment.end, text: segment.text.trim() }))
          .sort((a, b) => a.start - b.start)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
}

export const plugin = {
  name: 'asr',
  inject: ['dataset', 'compute'],
  apply(ctx: Context): void {
    new AsrServiceImpl(ctx)
    ctx.dataset.registerStep({
      id: 'asr',
      title: '语音识别',
      description: '识别每段切片的文本，识别模型按数据集的语言选',
      order: 40,
      skippable: false,
      async run(step) {
        const tmp = await mkdtemp(join(tmpdir(), 'cyrano-asr-'))
        try {
          const result = join(tmp, 'texts.json')
          await runCleaningScript(ctx.compute, step, {
            title: '语音识别',
            scripts,
            entry: 'asr.py',
            models: asrModelRefs[step.dataset.language],
            args: ['--input', '{{workspace}}/in', '--output', '{{workspace}}/texts.json', '--language', step.dataset.language, ...asrModels[step.dataset.language]],
            fetch: { 'texts.json': result },
            skipOutput: true,
          })
          // 音频不用传回来：同一块磁盘上用硬链接，省得复制；不行再复制。
          for (const name of await readdir(step.input)) {
            if (name.startsWith('.')) continue
            await link(join(step.input, name), join(step.output, name)).catch(() =>
              copyFile(join(step.input, name), join(step.output, name)),
            )
          }
          return { texts: JSON.parse(await readFile(result, 'utf8')) as Record<string, string> }
        } finally {
          await rm(tmp, { recursive: true, force: true })
        }
      },
      // 一次识别多份素材：脚本只起一次，识别模型只加载一次。
      // 逐份各起一次的话，几百段切片每段都要等模型加载，整批要花一两个小时。
      async runMany(batch) {
        const tmp = await mkdtemp(join(tmpdir(), 'cyrano-asr-'))
        try {
          const result = join(tmp, 'texts.json')
          await ctx.compute.withWorkspace(async (ws) => {
            for (const item of batch.items) {
              await uploadAudioDir(ws, `in/${item.materialId}`, item.input, {
                signal: batch.signal,
                log: batch.log,
                exclude: (path) => path.split('/').some((part) => part.startsWith('.')),
              })
            }
            await ws.uploadDir('code', scripts, { exclude: (path) => path.includes('__pycache__') })
            const run = await ws.run({
              environment: 'clean',
              script: { path: 'code/asr.py' },
              args: ['--input', '{{workspace}}/in', '--output', '{{workspace}}/texts.json', '--language', batch.dataset.language, ...asrModels[batch.dataset.language]],
              models: asrModelRefs[batch.dataset.language],
              signal: batch.signal,
              onLine: batch.log,
              onProgress: batch.progress,
            })
            if (run.code !== 0) {
              throw new AppError(500, ErrorCodes.preprocessFailed, '语音识别脚本运行失败', {
                script: 'asr.py',
                exitCode: run.code,
                stdout: run.stdout.slice(-4000),
                stderr: run.stderr.slice(-4000),
              })
            }
            await ws.download('texts.json', result)
          })
          const all = JSON.parse(await readFile(result, 'utf8')) as Record<string, string>
          const texts: Record<number, Record<string, string>> = {}
          for (const item of batch.items) {
            const found: Record<string, string> = {}
            for (const name of await readdir(item.input)) {
              if (name.startsWith('.')) continue
              await link(join(item.input, name), join(item.output, name)).catch(() =>
                copyFile(join(item.input, name), join(item.output, name)),
              )
              found[name] = all[`${item.materialId}/${name}`] ?? ''
            }
            texts[item.materialId] = found
          }
          return { texts }
        } finally {
          await rm(tmp, { recursive: true, force: true })
        }
      },
    })
  },
}
