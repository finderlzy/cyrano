// 计算端与计算容器之间的内部约定：计算容器里接收计算任务的程序对外的 HTTP 接口。
// 浏览器不访问它，只有计算端插件访问；字段和错误码只在这两边之间成立。
//
// 接口一览（都在计算容器的地址下）：
//   GET    /health                                   计算容器的状态：各环境是否可用、有没有显卡、能同时跑几个、常驻进程
//   POST   /workspaces                               建一个临时工作目录
//   DELETE /workspaces/{id}                          停掉里面的进程，删掉整个目录
//   PUT    /workspaces/{id}/files/{path}             传一个输入文件（请求体就是内容）
//   POST   /workspaces/{id}/links                    把模型缓存里的文件放进工作目录
//   GET    /workspaces/{id}/files?dir=               列出文件
//   GET    /workspaces/{id}/files/{path}             取回一个文件
//   POST   /workspaces/{id}/runs                     在某个环境里跑一次脚本
//   GET    /workspaces/{id}/runs/{run}?since=&wait=  进度和日志（长轮询）
//   POST   /workspaces/{id}/runs/{run}/cancel        取消
//   GET    /cache/{sha256}                           模型缓存里有没有这个文件
//   PUT    /cache/{sha256}?name=                     放进模型缓存
//   POST   /services                                 确保某个常驻进程在跑，返回它
//   GET    /services/{name}                          常驻进程的状态
//   DELETE /services/{name}                          停掉常驻进程
//   GET    /services/{name}/files/{sha256}           常驻进程的临时文件在不在
//   PUT    /services/{name}/files/{sha256}?name=     给常驻进程传一个临时文件，进程停下时删掉
//   *      /services/{name}/http/{path}              转发给常驻进程
//   GET    /models                                   各模型的文件和是否已在缓存里
//   POST   /models/ensure                            确保一批模型都在（缺的下载），返回一个任务；带 workspace 时下载期间算该工作目录在用
//   GET    /models/jobs/{id}?since=&wait=            下载的进度和日志（长轮询），结束时给出成功或失败
//   GET    /audit                                    最近起过的进程：命令行、工作目录、环境变量，供检查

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
}

export interface HealthResponse {
  version: 1
  gpu: boolean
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
