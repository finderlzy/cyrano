// 计算端与计算容器之间的内部约定：计算容器里接收计算任务的程序对外的 HTTP 接口。
// 浏览器不访问它，只有计算端插件访问；字段和错误码只在这两边之间成立。
//
// 口令：计算容器设了 CYRANO_COMPUTE_TOKEN，除 /health 外的请求都要带 Authorization: Bearer <口令>，否则 401 unauthorized。
//
// 接口一览（都在计算容器的地址下）：
//   GET    /health                                   计算容器的状态：各环境是否可用、显卡能不能用、能同时跑几个、常驻进程；设了口令而没带对时只回 HealthMinimal
//   POST   /workspaces                               建一个临时工作目录
//   DELETE /workspaces/{id}                          停掉里面的进程，删掉整个目录
//   PUT    /workspaces/{id}/files/{path}             传一个输入文件（请求体就是内容）
//   PUT    /workspaces/{id}/files/{path}?offset=     按块上传：请求体追加到已收下的内容之后，offset 必须等于已有的大小，
//                                                    对不上返回 409 offset_mismatch，details.size 是已有的大小；
//                                                    带 x-total-size（和 x-sha256）的那一块收满后校验整个文件，通过才算完成（201），否则 200
//   GET    /workspaces/{id}/files/{path}?partial=1   按块上传已收下多少字节（没有就是 0）；文件已收齐则 complete 为真、size 是文件大小。断线后从这里接着传
//   POST   /workspaces/{id}/links                    把模型缓存里的文件放进工作目录
//   GET    /workspaces/{id}/files?dir=               列出文件
//   GET    /workspaces/{id}/files/{path}             取回一个文件
//   POST   /workspaces/{id}/runs                     在某个环境里跑一次脚本
//   GET    /workspaces/{id}/runs/{run}?since=&wait=  进度和日志（长轮询）
//   POST   /workspaces/{id}/runs/{run}/cancel        取消
//   GET    /cache/{sha256}                           模型缓存里有没有这个文件
//   PUT    /cache/{sha256}?name=                     放进模型缓存
//   POST   /services                                 确保某个常驻进程在跑，立即返回它的状态（还在启动就是 starting）；
//                                                    启动在后台做，调用方轮询 GET /services/{name}?wait= 直到 running 或带着 failure 停下
//   GET    /services/{name}?wait=                    常驻进程的状态和最近的输出；带 wait 时还在启动就等到状态变了或 wait 毫秒到了再回（长轮询，最多 30 秒）
//   DELETE /services/{name}                          停掉常驻进程
//   GET    /services/{name}/files/{sha256}           常驻进程的临时文件在不在
//   PUT    /services/{name}/files/{sha256}?name=     给常驻进程传一个临时文件，进程停下时删掉
//   *      /services/{name}/http/{path}              转发给常驻进程
//   GET    /models                                   各模型的文件和是否已在缓存里
//   POST   /models/ensure                            确保一批模型都在（缺的下载），返回一个任务；带 workspace 时下载期间算该工作目录在用
//   GET    /models/jobs/{id}?since=&wait=            下载的进度和日志（长轮询），结束时给出成功或失败
//   GET    /audit                                    最近起过的进程：命令行、工作目录、环境变量，供检查

/** 按块上传的响应：size 是此刻已收下的字节数，complete 表示整个文件已收齐、校验通过。 */
export interface UploadProgress {
  path?: string
  size: number
  complete: boolean
}

/** 参数、环境变量和标了模板的文件里可以写的占位符，由计算容器换成它那一侧的路径。 */
export const placeholders = {
  /** 本次任务的临时工作目录。 */
  workspace: '{{workspace}}',
  /** 环境的根目录（例如 GSV 源码目录）。 */
  source: '{{source}}',
  /** 常驻进程要监听的端口。 */
  port: '{{port}}',
  /** 常驻进程自己的临时目录。 */
  service: '{{service}}',
} as const

/** 出错时的响应体，与前后端接口同形。 */
export interface AgentError {
  code: string
  message: string
  details?: Record<string, unknown>
}

/** 计算容器的错误码。 */
export const AgentErrorCodes = {
  notFound: 'not_found',
  invalidRequest: 'invalid_request',
  digestMismatch: 'digest_mismatch',
  notCached: 'not_cached',
  environmentUnavailable: 'environment_unavailable',
  serviceFailed: 'service_failed',
  serviceStopped: 'service_stopped',
  workspaceBusy: 'workspace_busy',
  offsetMismatch: 'offset_mismatch',
  unauthorized: 'unauthorized',
} as const

/** 模型下载任务的状态。 */
export interface ModelJobStatus {
  id: string
  status: 'running' | 'done' | 'failed'
  /** since 之后的日志行。 */
  lines: string[]
  next: number
  /** 总进度，0 到 1：已下载的字节数占要下的字节数。 */
  progress: number
  /** 失败原因，失败时才有。 */
  error?: string
}

export interface EnvironmentHealth {
  available: boolean
  /** 不可用的原因。 */
  reason: string | null
}

export type ServiceState = 'starting' | 'running' | 'stopped'

export interface ServiceInfo {
  name: string
  /** 每次启动都换一个编号，调用方据此知道它重启过。 */
  id: string
  environment: string
  status: ServiceState
  startedAt: string
  /** 空闲多久自动停，毫秒。 */
  idleMs: number
  /** 退出码，停下后才有。 */
  exitCode?: number | null
  /** 最近的输出，供排查。 */
  log?: string[]
  /**
   * 启动失败的原因，只在启动失败而停下时有：status 是原来同步启动时会回的 HTTP 状态码，error 是那时的响应体。
   * 启动放到后台后，调用方靠它还原原来的报错。
   */
  failure?: { status: number; error: AgentError }
}

/**
 * 显卡状态：
 *   checking        找到了驱动，正在用 torch 试，结果出来前是这个
 *   none            没有显卡设备
 *   driver_missing  有显卡设备，但找不到驱动（libcuda.so.1）
 *   unusable        找到了驱动，但 torch 用不了（显卡太老、驱动太低等），reason 说明原因
 *   ready           能用
 */
export type GpuState = 'checking' | 'none' | 'driver_missing' | 'unusable' | 'ready'

export interface GpuStatus {
  state: GpuState
  /** 额外加进子进程 LD_LIBRARY_PATH 的驱动目录；系统自己找得到、或没找到驱动时为 null。 */
  driverDir: string | null
  reason: string | null
}

/** 设了口令而请求没带对时 /health 的回答：只说在线，以及要口令还是口令不对。 */
export interface HealthMinimal {
  version: 1
  online: true
  auth: 'required' | 'denied'
}

export interface HealthResponse {
  version: 1
  /** 设了口令且请求带对了才有。 */
  auth?: 'ok'
  /** 真能用显卡，即 gpuStatus.state 为 ready；调用方据此决定用不用 GPU。 */
  gpu: boolean
  gpuStatus: GpuStatus
  /** 能同时跑几个任务。 */
  concurrency: number
  environments: Record<string, EnvironmentHealth>
  services: ServiceInfo[]
}

/** 要跑的脚本：环境里自带的（相对环境根目录），或者已经传进工作目录的。 */
export type ScriptRef = { builtin: string } | { path: string }

export interface RunRequest {
  environment: string
  script: ScriptRef
  args?: string[]
  /** 额外的环境变量。 */
  vars?: Record<string, string>
  /**
   * 工作目录：临时工作目录（默认），或者 source：临时工作目录里一个为环境根目录每一项建了链接的目录，
   * 按相对路径找得到环境自带的文件，写下的东西落在临时工作目录里。
   */
  cwd?: 'workspace' | 'source'
}

export interface RunStatus {
  id: string
  status: 'running' | 'exited'
  /** 退出码；被信号结束时为 null。 */
  code: number | null
  signal: string | null
  /** since 之后的输出行，标准输出和标准错误按到达顺序混在一起。 */
  lines: string[]
  /** 下次从哪一行接着取。 */
  next: number
  /** 结束后给出两路输出的最后一段。 */
  stdout?: string
  stderr?: string
}

export interface FileEntry {
  /** 相对工作目录。 */
  path: string
  size: number
}

export interface LinkRequest {
  path: string
  sha256: string
}

export interface ServiceRequest {
  name: string
  environment: string
  script: { builtin: string }
  args?: string[]
  vars?: Record<string, string>
  /** 启动前写进常驻进程临时目录的小文本文件，键是相对路径。 */
  files?: Record<string, string>
  /** 这个地址返回 500 以下就算启动好了。 */
  readyPath: string
  /** 空闲多久自动停，毫秒。 */
  idleMs: number
  /** 等它启动好最多多久，毫秒。 */
  startTimeoutMs?: number
}

/** 一次起进程的记录。 */
export interface AuditEntry {
  at: string
  kind: 'run' | 'service' | 'template'
  environment?: string
  argv?: string[]
  cwd?: string
  /** 调用方给的和环境自带的环境变量（不含系统的 PATH 等）。 */
  vars?: Record<string, string>
  /** 标了模板的文件替换后的内容。 */
  text?: string
}
