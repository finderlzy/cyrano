// 清洗步骤共用的做法：经计算端在清洗环境里跑步骤插件自带的脚本。
// 上一步的产出传进临时工作目录的 in/，脚本目录传进 code/，脚本把结果写进 out/，跑完取回到这一步的产出目录。
// 参数里只写占位符，交给脚本的都是计算容器那一侧的路径。
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ErrorCodes, type ComputeService, type PreprocessStepContext } from '@cyrano/shared'
import { AppError } from './index'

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
    await ws.uploadDir('in', step.input, { exclude: (path) => path.split('/').some((part) => part.startsWith('.')) })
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
