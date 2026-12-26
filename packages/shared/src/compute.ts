// 计算端对其他插件提供的服务。
// 所有要用显卡的计算都经它交给计算容器；别的插件不知道计算容器在哪，
// 也不自己起计算用的进程。交过去的是文件，拿回来的也是文件，参数里不出现宿主的路径。

/** 一份环境的情况，由计算容器报告。 */
export interface ComputeEnvironmentStatus {
  available: boolean
  /** 不可用的原因。 */
  reason: string | null
}

/** 计算端报告的显卡状态，各状态的含义见计算端的 protocol.ts。 */
export interface ComputeGpuStatus {
  state: 'checking' | 'none' | 'driver_missing' | 'unusable' | 'ready'
  /** 额外加进子进程的驱动目录；系统自己找得到、或没找到驱动时为 null。 */
  driverDir: string | null
  reason: string | null
}

export interface ComputeStatus {
  /** 计算容器的地址，不含口令。 */
  url: string
  /** 最近一次能不能连上，且口令没问题。 */
  reachable: boolean
  /** 口令的情况：none 计算端没设口令，ok 口令对，required 要口令而没给，denied 给了但不对，null 没连上。 */
  access: 'none' | 'ok' | 'required' | 'denied' | null
  /** 真能用显卡（gpuStatus.state 为 ready）。 */
  gpu: boolean
  /** 显卡状态；连不上计算容器时为 null。 */
  gpuStatus: ComputeGpuStatus | null
  /** 能同时跑几个任务。 */
  concurrency: number
  environments: Record<string, ComputeEnvironmentStatus>
  /** 常驻进程的状态，键是名字。 */
  services: Record<string, { id: string; status: 'starting' | 'running' | 'stopped' }>
  /** 连不上时的原因。 */
  error: string | null
}

/** 一个按需下载的模型的情况。 */
export interface ComputeModelStatus {
  /** 引用：环境/模型，如 gsv/pretrained。 */
  ref: string
  environment: string
  name: string
  title: string
  files: Array<{ path: string; size: number; present: boolean }>
  /** 各组的名字，任务按组（环境/模型#组）要模型。 */
  groups: string[]
}

/** 计算容器里的路径占位符：参数、环境变量和标了模板的文件里写它们，由计算容器换成那一侧的路径。 */
export const computePlaceholders = {
  workspace: '{{workspace}}',
  source: '{{source}}',
  port: '{{port}}',
  service: '{{service}}',
} as const

export interface ComputeRunOptions {
  /** 环境名，例如 clean、gsv。 */
  environment: string
  /** 环境自带的脚本（相对环境根目录），或者已经传进工作目录的脚本（相对工作目录）。 */
  script: { builtin: string } | { path: string }
  args?: string[]
  vars?: Record<string, string>
  /** 工作目录：临时工作目录（默认），或者“看起来是环境根目录”的目录（相对路径找得到环境自带的文件，写下的东西仍在临时工作目录里）。 */
  cwd?: 'workspace' | 'source'
  signal?: AbortSignal
  /** 这次要用的模型（引用，如 clean/uvr5#separate）：缺的先下载，下载的进度写进 onLine，再跑脚本。 */
  models?: string[]
  /** 每一行输出。 */
  onLine?: (line: string) => void
  /** 单独一行“progress 0.42”是进度，0 到 1。 */
  onProgress?: (fraction: number) => void
}

export interface ComputeRunResult {
  code: number
  /** 两路输出的最后一段，供排查。 */
  stdout: string
  stderr: string
}

/** 一个任务在计算容器那一侧的临时工作目录。用完由计算端删掉。 */
export interface ComputeWorkspace {
  /**
   * 把宿主上的文件传进去；template 为真时，计算容器会把里面的占位符换掉。
   * 大文件分块传，断线能接着传；onProgress 在每块传完后报已传的比例（0 到 1），小文件只在传完时报一次。
   */
  upload(path: string, file: string, options?: { template?: boolean; onProgress?: (fraction: number) => void }): Promise<void>
  /** 把一段内容写进去。 */
  write(path: string, content: string | Buffer, options?: { template?: boolean }): Promise<void>
  /** 把宿主上的整个目录传进去。 */
  uploadDir(path: string, dir: string, options?: { exclude?: (relative: string) => boolean }): Promise<void>
  /** 大文件（模型）先进模型缓存，已缓存的不重传，再放进工作目录。 */
  linkCached(path: string, file: string): Promise<void>
  /** 跑一次脚本，等它结束。非零退出不抛错，由调用方看 code。被中止时抛错。 */
  run(options: ComputeRunOptions): Promise<ComputeRunResult>
  /** 列出某个目录（相对工作目录）下的全部文件。 */
  list(dir?: string): Promise<Array<{ path: string; size: number }>>
  /** 取回一个文件。 */
  download(path: string, file: string): Promise<void>
  /** 把某个目录取回到宿主上的 target；同名同大小的文件跳过。返回取回的相对路径。 */
  downloadDir(dir: string, target: string): Promise<string[]>
}

export interface ComputeServiceRequest {
  /** 常驻进程的名字，同名只有一个。 */
  name: string
  environment: string
  script: { builtin: string }
  args?: string[]
  vars?: Record<string, string>
  /** 启动前写进它临时目录的小文本文件，键是相对路径。 */
  files?: Record<string, string>
  /** 这个地址返回 500 以下就算启动好了。 */
  readyPath: string
  /** 空闲多久自动停，毫秒。 */
  idleMs: number
  startTimeoutMs?: number
  /** 起来之前要先备好的模型（引用，如 gsv/pretrained#bert）：缺的先下载。 */
  models?: string[]
}

/** 一个在跑的常驻进程。 */
export interface ComputeServiceHandle {
  /** 每次启动都不同；变了说明重启过。 */
  id: string
  /** 经计算端转发的访问地址，后面直接接常驻进程自己的路径。不含口令。 */
  url: string
  /** 访问这个地址要带的请求头（计算端设了口令时有认证头），直接发请求的地方都要带上；不要写进日志和错误信息。 */
  headers: Record<string, string>
  /** 给它传一个临时文件（例如参考音频），已经在的不重传；它停下时删掉。返回那一侧的路径。 */
  uploadFile(file: string): Promise<string>
}

// ---- 资源租约 ----
// 三种寿命比任务长的占用（显卡、常驻推理服务、计算端工作区）都在这里登记：
// 占用时登记，持有者定期续约，到期没人续约才算释放。实现见计算端插件的 ResourceRegistry。

/** 三种资源。显卡只有一张，按“整张”算。 */
export type ResourceKey =
  | { kind: 'gpu' }
  /** 常驻推理服务，如 gsv-tts。 */
  | { kind: 'service'; name: string }
  /** 计算端工作区。 */
  | { kind: 'workspace'; id: string }

/** 显卡的两种占法：独占（训练）和共用（推理服务、变声）。 */
export type GpuMode = 'exclusive' | 'shared'

export interface LeaseHolder {
  /** 持有它的任务编号；不属于任何任务（常驻服务、导入时的检查）为 null。 */
  task: number | null
  /** 给人看的说法，例如“RVC 训练”“GSV 推理服务”。 */
  label: string
}

export interface Lease {
  id: string
  resource: ResourceKey
  /** 显卡和常驻服务有值（常驻服务算共用显卡），工作区为 null。 */
  gpu: GpuMode | null
  holder: LeaseHolder
  /** 能不能被要走：给了 revoke 的能（推理服务停掉就行），训练、变声不能。 */
  revocable: boolean
  acquiredAt: string
  renewedAt: string
  /** 到这个时间还没续约就算放开。 */
  expiresAt: string
  /** 附带信息，例如工作区的计算端地址和运行编号。 */
  data: Record<string, unknown>
}

export interface AcquireOptions {
  label: string
  /** 不给就取“当前任务”，不在任务里就是 null；明确给 null 表示不属于任何任务。 */
  task?: number | null
  /** 要显卡时必给；要常驻服务时默认 shared。 */
  gpu?: GpuMode
  /** 别人要整张显卡时调它让出；返回后算放开。 */
  revoke?: (reason: string) => Promise<void>
  /** 到期时长，默认 60 秒。 */
  ttlMs?: number
  /** 等资源空出来时，取消任务就不再等；不给就取当前任务的。 */
  signal?: AbortSignal
  data?: Record<string, unknown>
}

export interface LeaseHandle {
  readonly lease: Lease
  /** 续约。拿到后默认每三分之一到期时长自动续一次，直到放开或持有的任务结束。 */
  renew(): void
  /** 改附带信息（例如记下运行编号）。 */
  update(data: Record<string, unknown>): void
  release(): Promise<void>
}

export interface ResourceRegistry {
  /**
   * 申请。
   * 独占显卡：先和计算端对账，再让能让出的占用让出，让不出的就等（取消才不等）。
   * 共用显卡：有人独占时直接抛 409 gpu_busy，不排队。
   */
  acquire(resource: ResourceKey, options: AcquireOptions): Promise<LeaseHandle>
  /** 申请、做事、放开（不论成败）。 */
  using<T>(resource: ResourceKey, options: AcquireOptions, fn: (lease: LeaseHandle) => Promise<T>): Promise<T>
  /** 现在的全部租约，给日志和排查接口用。 */
  list(): Lease[]
  /** 某个任务持有的租约全部放开（任务结束时兜底）。 */
  releaseHeldBy(task: number): Promise<void>
}

/** 计算端地址的现状，给设置页显示；口令不出现在里面。 */
export interface ComputeAddress {
  /** 现在在用的地址，不含口令。 */
  url: string
  /** 地址里带了口令。 */
  hasToken: boolean
  /** 地址从哪来：saved 设置页保存的，configured 部署时给的，default 本机默认。 */
  source: 'saved' | 'configured' | 'default'
}

/** 设置页读写计算端地址的响应：现在的地址，以及最近一次连它的结果。 */
export interface ComputeAddressInfo extends ComputeAddress {
  /** 连的结果：ok 连上了，unreachable 连不上，required 要口令而没给，denied 口令不对。 */
  result: 'ok' | 'unreachable' | 'required' | 'denied'
  /** 给用户看的一句话。 */
  message: string
}

export interface ComputeService {
  /** 显卡、常驻服务、工作区的租约。换计算端地址时不丢。 */
  readonly resources: ResourceRegistry
  status(): ComputeStatus
  /** 现在用的地址（不含口令）和来源。 */
  address(): ComputeAddress
  /** 保存并马上换用这个地址；空串清掉保存的，回到部署时给的或默认的。 */
  setAddress(raw: string): Promise<ComputeStatus>
  /** 马上问一次计算容器。 */
  refresh(): Promise<ComputeStatus>
  /**
   * 等计算端的显卡检查做完（状态不再是 checking），最多等 timeoutMs（默认一分钟）。
   * 连不上或不在检查时马上返回；超时也返回最近一次的状态，由调用方按它决定。
   * 起要用显卡的进程前先调它，免得检查中被当成没有显卡。
   */
  waitGpuChecked(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ComputeStatus>
  /** 这份环境能不能用。读最近一次的结果。 */
  available(environment: string): boolean
  /** 计算容器能同时跑几个任务。 */
  concurrency(): number
  /** 开一个临时工作目录，fn 做完（不论成败）就删掉。 */
  withWorkspace<T>(fn: (workspace: ComputeWorkspace) => Promise<T>): Promise<T>
  /** 各按需下载的模型有没有下好。 */
  models(): Promise<ComputeModelStatus[]>
  /**
   * 确保这些模型都在缓存里（引用，如 gsv/pretrained#bert），缺的下载；日志写进 onLine，总进度写进 onProgress。
   * 下不下来抛 502 model_download_failed。
   * 为某个工作目录下载时给 workspace，下载期间计算端不会把它当成没人用而清掉。
   */
  ensureModels(
    refs: string[],
    options?: { onLine?: (line: string) => void; onProgress?: (fraction: number) => void; signal?: AbortSignal; workspace?: string },
  ): Promise<void>
  /** 让这个文件进模型缓存，返回那一侧的路径。已缓存的不重传。 */
  cache(file: string): Promise<string>
  /** 确保常驻进程在跑；空闲停下后再要会重新起。环境不可用抛 409 environment_not_ready。 */
  ensureService(request: ComputeServiceRequest): Promise<ComputeServiceHandle>
  stopService(name: string): Promise<void>
}

declare module 'cordis' {
  interface Context {
    compute: ComputeService
  }
  interface Events {
    /** 计算容器的情况变了（连上、断开、环境可用与否、常驻进程启停）。 */
    'compute/status'(status: ComputeStatus): void
  }
}
