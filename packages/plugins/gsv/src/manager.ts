// GSV 适配的核心：推理服务的起停、模型切换、合成，识别权重，以及特征提取和训练的编排。
// GSV 的所有细节（命令行、配置文件、接口地址和参数名、权重怎么认）只在这里；在哪里跑只有计算端知道。
//
// 推理服务是计算容器里的常驻进程，空闲到时由计算容器停掉；再合成时这里发现它没了，就重新要一个。
// 模型和参考音频按文件交给计算端，拿到那一侧的路径再交给推理服务。
import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import {
  computePlaceholders,
  ErrorCodes,
  type ComputeService,
  type ComputeServiceHandle,
  type GsvExtension,
  type GsvAudio,
  type GsvFeatureInput,
  type GsvModel,
  type GsvStatus,
  type GsvSynthesisOptions,
  type GsvSynthesisRequest,
  type GsvTrainInput,
  type GsvTrainResult,
  type GsvWeightsInfo,
  type LeaseHandle,
} from '@cyrano/shared'
import { AppError, pluginAsset } from '@cyrano/server-util'
import { GsvExtensionRegistry } from './extensions'
import { HttpUnreachable, httpRequest, parseBody } from './http'
import { GsvTrainer, scriptFailed } from './training'

const weightsScript = pluginAsset('gsv', 'scripts/weights.py')

// GSV 环境自带的 PYTHONPATH 条目（相对 GSV 目录，空串是目录本身），以环境清单为准。
// 扩展给了 PYTHONPATH 就会盖掉环境自带的那份，所以拼起来时要把它们接在扩展的后面。
const environmentPythonPath: string[] = (
  JSON.parse(readFileSync(pluginAsset('gsv', 'environment.json'), 'utf8')) as { pythonPath?: string[] }
).pythonPath ?? ['']

/** 推理服务在计算容器里的名字。 */
export const TTS_SERVICE = 'gsv-tts'

// Cyrano 自己写进推理服务目录的文件，扩展不能占用。
const CONFIG_FILE = 'tts_infer.yaml'

// 推理服务启动前要备好的模型（不含训练用的底模）：文本和音色模型、中文注音。
const INFERENCE_MODELS = ['gsv/pretrained#bert', 'gsv/pretrained#hubert', 'gsv/pretrained#sv', 'gsv/pretrained#langdetect', 'gsv/g2pw']

// 推理服务启动配置里不是角色模型的部分，路径相对 GSV 目录。
// 角色模型启动时直接装上，推理侧不碰底模：只做推理的用户用不着下底模。
// version 只是 GSV 初始化的起点（决定语言表和文件找不到时回退的默认路径）；
// 装上声学权重后 GSV 按权重文件头重新认出版本，所以 v2Pro、v2ProPlus 的角色模型都能起来。
const BASE_MODEL = {
  version: 'v2Pro',
  bert: 'GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large',
  hubert: 'GPT_SoVITS/pretrained_models/chinese-hubert-base',
}

export interface GsvManagerOptions {
  compute: () => ComputeService
  /** 推理服务空闲多久自动停，毫秒。 */
  idleMs: number
  /** 等推理服务就绪最多多久。 */
  startTimeoutMs?: number
}

/** 推理服务这次启动时装着的那对权重（那一侧的路径）和显示名。 */
interface Loaded {
  gpt: string
  sovits: string
  label: string
}

// Cyrano 的调参说法换成 GSV 推理服务的参数名。没给的不传，由 GSV 取默认值。
function gsvOptions(options: GsvSynthesisOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  if (options.speed !== undefined) body.speed_factor = options.speed
  return body
}

function isFile(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

/** 推理服务已经停下（空闲到时、被停掉、崩了），重新要一个再做一遍。 */
class ServiceGone extends Error {}

export class GsvManager {
  private readonly options: GsvManagerOptions
  private readonly startTimeoutMs: number
  private handle: ComputeServiceHandle | null = null
  // 拿到 handle 时计算端的地址；之后地址变了，handle 就作废。
  private handleComputeUrl: string | null = null
  // 推理服务在资源租约里的登记。别人要独占显卡时，租约模块调 stop 来让出。
  private lease: LeaseHandle | null = null
  private starting = false
  private loaded: Loaded | null = null
  // 在跑的这个推理服务是按哪份启动配置拉起的；扩展变了、和它对不上，就说明旧了。
  private startedWith: string | null = null
  private readonly extensions = new GsvExtensionRegistry([CONFIG_FILE], () => this.extensionsChanged())
  private disposed = false
  // 主动停过几次。合成途中被主动停掉（例如要训练）就不再重新拉起，直接报错。
  private stops = 0
  private readonly controller = new AbortController()
  // 起服务、切换模型、合成排成一队，同一时刻只有一个在和推理服务打交道。
  private queue: Promise<unknown> = Promise.resolve()
  private readonly trainer: GsvTrainer

  constructor(options: GsvManagerOptions) {
    this.options = options
    this.startTimeoutMs = options.startTimeoutMs ?? 180_000
    this.trainer = new GsvTrainer({
      compute: () => options.compute(),
      useGpu: () => options.compute().status().gpu,
      signal: this.controller.signal,
      ensureAvailable: () => this.ensureAvailable(),
    })
  }

  status(): GsvStatus {
    if (this.starting) return { status: 'starting', model: null }
    if (!this.handle || !this.alive(this.handle)) return { status: 'stopped', model: null }
    return { status: 'running', model: this.loaded?.label ?? null }
  }

  /** 拉起推理服务并直接装上这对权重；已经在跑就换成它。 */
  start(model: GsvModel): Promise<void> {
    return this.loadModel(model)
  }

  async stop(): Promise<void> {
    this.stops += 1
    await this.stopServer()
  }

  /**
   * 登记推理服务的扩展，返回撤销的办法。登记和撤销都可能改变启动配置，
   * 配置变了就把旧的推理服务停掉，下次合成按新配置拉起（见 extensionsChanged）。
   */
  addExtension(extension: GsvExtension): () => void {
    return this.extensions.add(extension)
  }

  async loadModel(model: GsvModel): Promise<void> {
    this.checkWeightFiles(model)
    return this.exclusive(() =>
      this.retrying(async () => {
        const handle = await this.ensureServer(model)
        await this.switchTo(handle, model)
      }),
    )
  }

  async synthesize(request: GsvSynthesisRequest): Promise<GsvAudio> {
    this.checkWeightFiles(request.model)
    if (!isFile(request.refAudioPath)) {
      throw new AppError(422, ErrorCodes.referenceFileMissing, `参考音频的文件不存在：${request.refAudioPath}`, {
        path: request.refAudioPath,
      })
    }
    return this.exclusive(() =>
      this.retrying(async () => {
        const handle = await this.ensureServer(request.model)
        await this.switchTo(handle, request.model)
        const refAudio = await this.upload(() => handle.uploadFile(request.refAudioPath))
        // 必填的几项放在后面，调参不会把它们盖掉。
        // 扩展补的参数垫在最底下，Cyrano 自己的参数同名时盖掉它们。
        const body = {
          ...this.extensions.requestParams(),
          ...request.params,
          ...gsvOptions(request.options),
          text: request.text,
          text_lang: request.textLang,
          ref_audio_path: refAudio,
          prompt_text: request.promptText,
          prompt_lang: request.promptLang,
          media_type: 'wav',
          streaming_mode: false,
        }
        const response = await this.call(handle, '/tts', { method: 'POST', body, timeoutMs: 30 * 60_000 })
        return { audio: response.body, mediaType: response.contentType.split(';')[0] || 'audio/wav' }
      }),
    )
  }

  async identifyWeights(model: Pick<GsvModel, 'gptPath' | 'sovitsPath'>): Promise<GsvWeightsInfo> {
    this.checkWeightFiles(model)
    await this.ensureAvailable()
    const compute = this.options.compute()
    // 权重进模型缓存，之后推理时就不用再传。
    const [gpt, sovits] = [await compute.cache(model.gptPath), await compute.cache(model.sovitsPath)]
    const result = await compute.withWorkspace(async (ws) => {
      await ws.upload('weights.py', weightsScript)
      return ws.run({
        environment: 'gsv',
        script: { path: 'weights.py' },
        args: [gpt, sovits],
        cwd: 'source',
        signal: this.controller.signal,
      })
    })
    const last = result.stdout.trim().split('\n').pop() ?? ''
    let answer: Record<string, unknown>
    try {
      answer = JSON.parse(last) as Record<string, unknown>
    } catch {
      throw scriptFailed('weights.py', result)
    }
    if (answer.ok === true && typeof answer.version === 'string') return { version: answer.version }
    if (answer.code === ErrorCodes.invalidWeights) {
      // 报错里指向那一侧的路径，换回宿主上的文件名，免得用户看不懂。
      const path = answer.path === gpt ? model.gptPath : answer.path === sovits ? model.sovitsPath : answer.path
      throw new AppError(422, ErrorCodes.invalidWeights, String(answer.message ?? '权重文件无法识别'), {
        path,
        reason: answer.reason,
      })
    }
    if (answer.code === ErrorCodes.weightsVersionMismatch) {
      throw new AppError(422, ErrorCodes.weightsVersionMismatch, String(answer.message ?? '两份权重的版本对不上'), {
        gpt: answer.gpt,
        sovits: answer.sovits,
      })
    }
    throw scriptFailed('weights.py', result)
  }

  extractFeatures(input: GsvFeatureInput): Promise<void> {
    return this.trainer.extractFeatures(input)
  }

  trainSovits(input: GsvTrainInput): Promise<GsvTrainResult> {
    return this.trainer.trainSovits(input)
  }

  trainGpt(input: GsvTrainInput): Promise<GsvTrainResult> {
    return this.trainer.trainGpt(input)
  }

  /** 关闭：不再接受新的请求，停掉推理服务，中止正在跑的特征提取和训练。 */
  async dispose(): Promise<void> {
    this.disposed = true
    this.controller.abort()
    await this.stop().catch(() => undefined)
    await this.queue.catch(() => undefined)
    await this.stop().catch(() => undefined)
  }

  // ---- 推理服务 ----

  // 扩展变了：排进队里，等在做的合成做完再看要不要停，所以不会打断进行中的合成。
  // 排在它后面的合成起服务时也会自己核对一遍，哪怕这里还没轮到，用的也是新配置。
  // 不动 stops：它只用来识别“合成途中被主动停掉”，而这里停的时候队里没有别的在做。
  private extensionsChanged(): void {
    if (this.disposed) return
    this.exclusive(async () => {
      if (this.handle && this.startedWith !== this.launchKey(this.launchConfig())) await this.stopServer()
    }).catch(() => undefined)
  }

  private async stopServer(): Promise<void> {
    const handle = this.handle
    this.handle = null
    this.loaded = null
    this.startedWith = null
    const lease = this.lease
    this.lease = null
    // 还在启动（没有句柄、只有租约）时也要真的停，否则让出显卡落空。
    try {
      if (handle || lease) await this.options.compute().stopService(TTS_SERVICE)
    } finally {
      await lease?.release()
    }
  }

  // 扩展给推理服务补的文件和环境变量。
  // PYTHONPATH 只在扩展给了的时候才设：设了就盖掉环境自带的，所以把环境自带的路径接在扩展的后面。
  private launchConfig(): { files: Record<string, string>; vars: Record<string, string> } {
    const extra = this.extensions.launch()
    const vars = { ...extra.vars }
    if (extra.pythonPath.length) {
      const own = environmentPythonPath.map((dir) => (dir ? `${computePlaceholders.source}/${dir}` : computePlaceholders.source))
      vars.PYTHONPATH = [...extra.pythonPath, ...own].join(':')
    }
    return { files: extra.files, vars }
  }

  // 启动配置的指纹，只看扩展带来的部分。Cyrano 自己的配置文件由显卡情况生成，不参与比较，免得显卡状态抖动引来无谓的重启。
  private launchKey(launch: { files: Record<string, string>; vars: Record<string, string> }): string {
    const { files } = launch
    const sorted = (record: Record<string, string>) => Object.entries(record).sort(([a], [b]) => a.localeCompare(b))
    return JSON.stringify({ files: sorted(files), vars: sorted(launch.vars) })
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  // 推理服务在用到一半时停下了（多半是刚好空闲到时），重新要一个再做一次。
  private async retrying<T>(task: () => Promise<T>): Promise<T> {
    const stops = this.stops
    try {
      return await task()
    } catch (error) {
      if (!(error instanceof ServiceGone)) throw error
      if (this.stops !== stops) {
        throw new AppError(502, ErrorCodes.gsvUnavailable, 'GSV 推理服务被停掉了', { reason: error.message })
      }
      this.handle = null
      this.loaded = null
      try {
        return await task()
      } catch (again) {
        if (again instanceof ServiceGone) {
          throw new AppError(502, ErrorCodes.gsvUnavailable, 'GSV 推理服务没有响应', { reason: again.message })
        }
        throw again
      }
    }
  }

  private alive(handle: ComputeServiceHandle): boolean {
    const status = this.options.compute().status()
    // 计算端换了地址，原来的句柄就作废了。
    if (this.handleComputeUrl !== null && this.handleComputeUrl !== status.url) return false
    const known = status.services[TTS_SERVICE]
    return !known || (known.id === handle.id && known.status === 'running')
  }

  private async ensureAvailable(): Promise<void> {
    if (this.disposed) throw new AppError(409, ErrorCodes.pluginDisabled, 'GSV 适配插件已关闭', { plugin: 'gsv' })
    const compute = this.options.compute()
    if (!compute.available('gsv')) await this.refreshUntilAvailable(compute)
    // 起服务、训练都要看显卡能不能用：计算端还在检查显卡就等它出结果，不然会按 CPU 起。
    await compute.waitGpuChecked({ signal: this.controller.signal })
  }

  private async refreshUntilAvailable(compute: ComputeService): Promise<void> {
    // 计算容器可能刚起来，问一次再下结论。
    await compute.refresh()
    if (!compute.available('gsv')) {
      const status = compute.status()
      throw AppError.conflict('计算容器里的 GSV 环境不可用', ErrorCodes.environmentNotReady, {
        compute: status.url,
        reason: status.reachable ? (status.environments.gsv?.reason ?? '计算容器里没有 GSV 环境') : status.error,
      })
    }
  }

  // 拉起时直接装 model；服务已经在跑就原样返回，换角色交给 switchTo。
  // 在跑的判断以计算端为准（可能刚好空闲停了），所以每次都带上权重，免得重新拉起时回退成 GSV 默认的底模。
  private async ensureServer(model: GsvModel): Promise<ComputeServiceHandle> {
    await this.ensureAvailable()
    const compute = this.options.compute()
    // 扩展变了而旧的还没停（例如停的任务还在排队）：先停，再按新配置拉起。
    // 配置只取这一次，下面起服务用的和记下的是同一份。
    const launch = this.launchConfig()
    const key = this.launchKey(launch)
    if (this.handle && this.startedWith !== key) await this.stopServer()
    this.starting = this.handle === null
    try {
      // 先登记再起：登记时有训练独占着显卡会直接报 409。服务停掉或计算端那边停了，租约随之放开或到期。
      this.lease = await compute.resources.acquire(
        { kind: 'service', name: TTS_SERVICE },
        {
          label: 'GSV 推理服务',
          task: null,
          gpu: 'shared',
          revoke: () => this.stop(),
          data: { url: compute.status().url },
        },
      )
      const gpt = await compute.cache(model.gptPath)
      const sovits = await compute.cache(model.sovitsPath)
      const gpu = compute.status().gpu
      // 配置文件由 Cyrano 生成，放在推理服务自己的临时目录里，不改 GSV 源码目录。JSON 也是合法的 YAML。
      const config = {
        custom: {
          device: gpu ? 'cuda' : 'cpu',
          is_half: gpu,
          version: BASE_MODEL.version,
          t2s_weights_path: gpt,
          vits_weights_path: sovits,
          bert_base_path: BASE_MODEL.bert,
          cnhuhbert_base_path: BASE_MODEL.hubert,
        },
      }
      const handle = await compute.ensureService({
        name: TTS_SERVICE,
        environment: 'gsv',
        script: { builtin: 'api_v2.py' },
        args: ['-a', '127.0.0.1', '-p', computePlaceholders.port, '-c', `${computePlaceholders.service}/tts_infer.yaml`],
        files: { ...launch.files, [CONFIG_FILE]: JSON.stringify(config, null, 2) },
        ...(Object.keys(launch.vars).length ? { vars: launch.vars } : {}),
        models: INFERENCE_MODELS,
        readyPath: '/docs',
        idleMs: this.options.idleMs,
        startTimeoutMs: this.startTimeoutMs,
      })
      // 换了一个进程：之前装的模型不算数了。
      // 新进程启动时装的就是这对权重。
      if (this.handle?.id !== handle.id) {
        this.loaded = { gpt, sovits, label: model.label ?? basename(model.sovitsPath) }
        this.startedWith = key
      }
      this.handle = handle
      this.handleComputeUrl = this.options.compute().status().url
      return handle
    } catch (error) {
      // 没起来：不留下一份没有服务的租约。
      if (this.handle === null) await this.releaseLease()
      if (error instanceof AppError) throw error
      // 计算容器连不上了：问一次，确实不可用就按环境未就绪报。
      if (!(await compute.refresh()).reachable || !compute.available('gsv')) {
        const status = compute.status()
        throw AppError.conflict('计算容器里的 GSV 环境不可用', ErrorCodes.environmentNotReady, {
          compute: status.url,
          reason: status.reachable ? (status.environments.gsv?.reason ?? null) : status.error,
        })
      }
      const details = (error as { details?: { details?: Record<string, unknown> } }).details?.details ?? {}
      throw new AppError(502, ErrorCodes.gsvUnavailable, 'GSV 推理服务没能启动', {
        reason: error instanceof Error ? error.message : String(error),
        ...details,
      })
    } finally {
      this.starting = false
    }
  }

  private async releaseLease(): Promise<void> {
    const lease = this.lease
    this.lease = null
    await lease?.release()
  }

  // 传参考音频时计算容器说推理服务没了，按“推理服务已经停下”处理，重新要一个。
  private async upload(fn: () => Promise<string>): Promise<string> {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof Error && error.name === 'ComputeUnavailable') throw new ServiceGone(error.message)
      throw error
    }
  }

  // 切换前先记为“没装模型”：只换成功一半时，下次一定会重新换。
  private async switchTo(handle: ComputeServiceHandle, model: GsvModel): Promise<void> {
    const compute = this.options.compute()
    const gpt = await compute.cache(model.gptPath)
    const sovits = await compute.cache(model.sovitsPath)
    if (this.loaded && this.loaded.gpt === gpt && this.loaded.sovits === sovits) return
    this.loaded = null
    const query = (path: string) => `weights_path=${encodeURIComponent(path)}`
    await this.call(handle, `/set_gpt_weights?${query(gpt)}`, { timeoutMs: 10 * 60_000 })
    await this.call(handle, `/set_sovits_weights?${query(sovits)}`, { timeoutMs: 10 * 60_000 })
    this.loaded = { gpt, sovits, label: model.label ?? basename(model.sovitsPath) }
  }

  private async call(
    handle: ComputeServiceHandle,
    path: string,
    options: { method?: string; body?: unknown; timeoutMs?: number },
  ) {
    const endpoint = path.split('?')[0]
    let response
    try {
      response = await httpRequest(`${handle.url}${path}`, { ...options, headers: handle.headers })
    } catch (error) {
      if (!(error instanceof HttpUnreachable)) throw error
      throw new AppError(502, ErrorCodes.gsvUnavailable, 'GSV 推理服务没有响应', { endpoint, reason: error.message })
    }
    // 计算容器说推理服务已经停下。
    if (response.status === 503) {
      const body = parseBody(response.body) as { code?: string } | string
      if (typeof body === 'object' && body?.code === 'service_stopped') throw new ServiceGone('推理服务已经停下')
    }
    if (response.status !== 200) {
      throw new AppError(502, ErrorCodes.gsvRequestFailed, 'GSV 推理服务返回了错误', {
        endpoint,
        status: response.status,
        response: parseBody(response.body),
      })
    }
    return response
  }

  // 事先拦下文件缺失，免得把 GSV 的原始报错透出去。
  private checkWeightFiles(model: Pick<GsvModel, 'gptPath' | 'sovitsPath'>): void {
    for (const path of [model.gptPath, model.sovitsPath]) {
      if (!isFile(path)) throw new AppError(422, ErrorCodes.invalidWeights, `权重文件不存在：${path}`, { path })
    }
  }
}
