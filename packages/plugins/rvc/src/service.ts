// RVC 适配：唯一知道 RVC 脚本怎么调的地方。检查外部权重、训练、变声都经计算端交给计算容器的 RVC 环境。
// 文件经工作区上传下载，脚本只拿到工作区里的路径（占位符），拿不到宿主路径；权重按内容缓存，重复变声不重传。
import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  ErrorCodes,
  suggestPitchShift,
  computePlaceholders,
  type ComputeService,
  type ComputeWorkspace,
  type RvcConversionInput,
  type RvcConversionResult,
  type RvcModelInfo,
  type RvcTrainingInput,
  type RvcTrainingOutput,
} from '@cyrano/shared'
import { AppError, pluginAsset } from '@cyrano/server-util'

const inspectScript = pluginAsset('rvc', 'scripts/check_model.py')
const trainScript = pluginAsset('rvc', 'scripts/train.py')
const convertScript = pluginAsset('rvc', 'scripts/convert.py')
const pitchScript = pluginAsset('rvc', 'scripts/pitch.py')

export interface RvcManagerOptions {
  compute: () => ComputeService
}

function isFile(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

function scriptFailed(script: string, stdout: string, stderr: string): AppError {
  return new AppError(500, ErrorCodes.rvcScriptFailed, `RVC 脚本 ${script} 执行失败`, {
    script,
    stdout,
    stderr,
  })
}

const lastLine = (text: string) => text.trim().split('\n').pop() ?? ''

function parseResult<T>(name: string, stdout: string, stderr: string): T {
  const line = stdout.trim().split('\n').pop() ?? ''
  try {
    const result = JSON.parse(line) as { ok?: boolean; result?: T; error?: string }
    if (result.ok && result.result !== undefined) return result.result
    throw new Error(result.error ?? '没有返回成功结果')
  } catch (error) {
    throw scriptFailed(name, stdout, `${stderr}\n${error instanceof Error ? error.message : String(error)}`)
  }
}

export class RvcManager {
  constructor(private readonly options: RvcManagerOptions) {}

  async inspectModel(file: string): Promise<RvcModelInfo> {
    if (!isFile(file) || !file.toLowerCase().endsWith('.pth')) {
      throw new AppError(422, ErrorCodes.rvcModelUnsupported, 'RVC 模型必须是可读取的 .pth 文件', { file })
    }
    const compute = this.options.compute()
    if (!compute.available('rvc')) throw new AppError(409, ErrorCodes.environmentNotReady, 'RVC 环境尚未就绪')
    return compute.withWorkspace(async (workspace) => {
      await workspace.upload('model.pth', file)
      await workspace.upload('check_model.py', inspectScript)
      const result = await workspace.run({
        environment: 'rvc',
        script: { path: 'check_model.py' },
        args: ['model.pth'],
      })
      // 读不出来（不是 RVC 权重、版本不对、文件坏了）都算不兼容，原因放进详情。
      let info: RvcModelInfo
      try {
        if (result.code !== 0) throw scriptFailed('check_model.py', result.stdout, result.stderr)
        info = parseResult<RvcModelInfo>('check_model.py', result.stdout, result.stderr)
      } catch {
        throw new AppError(422, ErrorCodes.rvcModelUnsupported, '无法识别为 RVC 模型', {
          reason: lastLine(result.stdout) || lastLine(result.stderr),
        })
      }
      if (info.sampleRate !== 40_000 || info.version !== 2) {
        throw new AppError(422, ErrorCodes.rvcModelUnsupported, '只支持 40 kHz、v2 的 RVC 模型', {
          sampleRate: info.sampleRate,
          version: info.version,
        })
      }
      return info
    })
  }

  async train(input: RvcTrainingInput): Promise<RvcTrainingOutput> {
    if (!input.entries.length) throw AppError.conflict('没有可用于训练的切片', ErrorCodes.datasetNoSlices)
    if (input.entries.some(({ audio }) => !isFile(audio))) {
      throw new AppError(422, ErrorCodes.rvcAudioInvalid, '训练切片文件不存在或无法读取')
    }
    const compute = this.options.compute()
    if (!compute.available('rvc')) throw new AppError(409, ErrorCodes.environmentNotReady, 'RVC 环境尚未就绪')
    // 特征提取要 hubert，训练要底模；音高用 rmvpe 时还要 rmvpe。
    await compute.ensureModels(['rvc/hubert', 'rvc/pretrained_v2', ...(input.params.pitchMethod === 'rmvpe' ? ['rvc/rmvpe'] : [])], {
      onLine: input.onLine,
      signal: input.signal,
    })
    await mkdir(input.outputDir, { recursive: true })
    // 训练要独占整张显卡：GSV 推理服务还占着就由租约模块让它停，RVC 不需要知道 GSV 的存在。
    return compute.resources.using({ kind: 'gpu' }, { label: 'RVC 训练', gpu: 'exclusive', signal: input.signal }, () => this.trainOnGpu(compute, input))
  }

  private trainOnGpu(compute: ComputeService, input: RvcTrainingInput): Promise<RvcTrainingOutput> {
    return compute.withWorkspace(async (workspace) => {
      await workspace.upload('train.py', trainScript)
      const entries: string[] = []
      for (const [index, entry] of input.entries.entries()) {
        const path = `audio/${String(index).padStart(6, '0')}.wav`
        await workspace.upload(path, entry.audio)
        entries.push(`${computePlaceholders.workspace}/${path}`)
      }
      const manifestPath = 'training.json'
      const modelName = `rvc_${randomUUID().replaceAll('-', '')}`
      await workspace.write(
        manifestPath,
        JSON.stringify({
          entries,
          work: `${computePlaceholders.workspace}/work`,
          epochs: input.params.epochs,
          batchSize: input.params.batchSize,
          pitchMethod: input.params.pitchMethod,
        }),
        { template: true },
      )
      const result = await workspace.run({
        environment: 'rvc',
        script: { path: 'train.py' },
        args: [`${computePlaceholders.workspace}/${manifestPath}`],
        cwd: 'source',
        signal: input.signal,
        onLine: input.onLine,
        onProgress: input.onProgress,
      })
      if (result.code !== 0) throw scriptFailed('train.py', result.stdout, result.stderr)
      const output = parseResult<{ weights: string; index: string | null; pitchMedian?: number | null }>('train.py', result.stdout, result.stderr)
      const weights = join(input.outputDir, `${modelName}.pth`)
      await workspace.download(output.weights, weights)
      let index: string | null = null
      if (output.index) {
        index = join(input.outputDir, `${modelName}.index`)
        await workspace.download(output.index, index)
      }
      return { weights, index, pitchMedian: output.pitchMedian ?? null }
    })
  }

  // 先在同一个工作区里量输入的音高中位数，据此算建议变调；没指定变调就用建议值，没有建议值按 0。
  // 量音高失败不拦变声：量不出就没有建议值，手填的变调照样能用。
  async convert(input: RvcConversionInput): Promise<RvcConversionResult> {
    if (!isFile(input.audio)) throw new AppError(422, ErrorCodes.rvcAudioInvalid, '输入音频文件不存在或无法读取')
    if (!isFile(input.weights) || (input.index && !isFile(input.index))) {
      throw new AppError(422, ErrorCodes.rvcModelUnsupported, '模型权重或索引文件不存在')
    }
    const compute = this.options.compute()
    if (!compute.available('rvc')) throw new AppError(409, ErrorCodes.environmentNotReady, 'RVC 环境尚未就绪')
    // 变声要 hubert；量输入音高总用 rmvpe。
    await compute.ensureModels(['rvc/hubert', 'rvc/rmvpe'], {
      onLine: input.onLine,
      // 下载占前 5%，量音高和变声占剩下的。
      onProgress: (fraction) => input.onProgress?.(fraction * 0.05),
      signal: input.signal,
    })
    // 变声和推理服务共用显卡；训练独占着时直接报 409，不排队。
    return compute.resources.using({ kind: 'gpu' }, { label: 'RVC 变声', gpu: 'shared', signal: input.signal }, () =>
      this.convertOnGpu(compute, input),
    )
  }

  private convertOnGpu(compute: ComputeService, input: RvcConversionInput): Promise<RvcConversionResult> {
    return compute.withWorkspace(async (workspace) => {
      await workspace.upload('input.audio', input.audio)
      const inputPitchMedian = await this.measurePitch(workspace, input)
      const suggestedPitchShift = suggestPitchShift(input.modelPitchMedian, inputPitchMedian)
      const pitchShift = input.pitchShift ?? suggestedPitchShift ?? 0
      input.onLine?.(
        `音高中位数：输入 ${inputPitchMedian?.toFixed(1) ?? '量不出'} Hz，模型 ${input.modelPitchMedian?.toFixed(1) ?? '无'} Hz，` +
          `建议变调 ${suggestedPitchShift ?? '无'}，实际变调 ${pitchShift}`,
      )

      await workspace.upload('convert.py', convertScript)
      await workspace.write('conversion.json', JSON.stringify({
        input: `${computePlaceholders.workspace}/input.audio`,
        output: `${computePlaceholders.workspace}/output.wav`,
        weights: `${computePlaceholders.workspace}/model.pth`,
        index: input.index ? `${computePlaceholders.workspace}/model.index` : '',
        pitchMethod: input.pitchMethod,
        pitchShift,
      }), { template: true })
      await workspace.linkCached('model.pth', input.weights)
      if (input.index) await workspace.linkCached('model.index', input.index)
      const result = await workspace.run({
        environment: 'rvc',
        script: { path: 'convert.py' },
        args: [`${computePlaceholders.workspace}/conversion.json`],
        cwd: 'source',
        signal: input.signal,
        onLine: input.onLine,
        onProgress: input.onProgress,
      })
      if (result.code !== 0) throw scriptFailed('convert.py', result.stdout, result.stderr)
      parseResult<{ duration: number }>('convert.py', result.stdout, result.stderr)
      await workspace.download('output.wav', input.output)
      return { pitchShift, suggestedPitchShift, inputPitchMedian }
    })
  }

  private async measurePitch(workspace: ComputeWorkspace, input: RvcConversionInput): Promise<number | null> {
    await workspace.upload('pitch.py', pitchScript)
    await workspace.write('pitch.json', JSON.stringify({ input: `${computePlaceholders.workspace}/input.audio` }), {
      template: true,
    })
    const result = await workspace.run({
      environment: 'rvc',
      script: { path: 'pitch.py' },
      args: [`${computePlaceholders.workspace}/pitch.json`],
      cwd: 'source',
      signal: input.signal,
    })
    if (result.code !== 0) return null
    try {
      return parseResult<{ pitchMedian: number | null }>('pitch.py', result.stdout, result.stderr).pitchMedian
    } catch {
      return null
    }
  }
}
