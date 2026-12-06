// 任务出错和剩余时间怎么对用户说（docs/ui.md 第 5 节）。
// 这里只做文字判断，不碰界面，所以能单独测。
//
// 错误先说发生了什么、再说怎么办，不贴异常原文；原文留在日志里，由“看日志”打开。
// 常见的原因（显存不够、磁盘满、计算端连不上、文件找不到、文件格式不对、素材是静音、素材太短）从错误信息和脚本输出里认出来；
// 认不出的统一写“出了未知错误”，给“看日志”和“重试”。
import type { Task } from '@cyrano/shared'
import { taskOverallPercent } from './tasks'

export interface ErrorExplanation {
  /** 发生了什么。 */
  what: string
  /** 怎么办。 */
  next: string
  /** 认得出原因；认不出的是 false，界面据此可以多提示一句看日志。 */
  known: boolean
}

interface Cause {
  what: string
  next: string
  match: RegExp
}

// 按先后判断：先看资源类的（显存、磁盘、计算端），再看模型文件（它的信息里也有“无法识别”，要先于通用的格式），最后看文件和素材类的（找不到文件、格式、太短）。
const causes: Cause[] = [
  {
    what: '显卡显存不够',
    next: '关掉其他占用显卡的程序后重试；训练时还可以调小批大小。',
    match: /out of memory|OutOfMemory|cudaErrorMemoryAllocation|CUBLAS_STATUS_ALLOC_FAILED|显存不足/i,
  },
  {
    what: '磁盘空间满了',
    next: '清理磁盘空间（用户数据所在的盘和计算容器所在的盘）后重试。',
    match: /No space left on device|ENOSPC|disk quota exceeded|磁盘.{0,4}(已满|满了|不足)/i,
  },
  {
    // 要先于“连不上计算端”：下载失败的信息里也带着 fetch failed，但计算容器其实好好的。
    what: '模型没能下载下来',
    next: '检查网络或代理后重试；已经下好的部分不用重下。',
    match: /模型没能下载|模型下载失败|ModelDownloadError/,
  },
  {
    what: '连不上计算端',
    next: '确认计算容器已经启动（设置页可以重新检测），再重试。',
    match: /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|socket hang up|fetch failed|计算容器|计算端/i,
  },
  {
    what: '模型文件损坏或不完整',
    next: '换一个模型，或重新训练、重新导入这个模型后再试。',
    match: /PytorchStreamReader|invalid load key|failed finding central directory|unpickling|invalid_weights|权重文件/i,
  },
  {
    // 要先于“格式不对”：ffmpeg 找不到文件时输出里也有 Error opening input。
    what: '要用的文件找不到了（可能被删除或移走了）',
    next: '把文件放回原处，或重新导入这份素材、重新建这个工程后再试。',
    match: /No such file or directory|ENOENT|找不到.{0,8}文件|文件.{0,4}(不存在|不见了)/i,
  },
  {
    what: '文件格式不对或已损坏',
    next: '换一个文件，或先转成常见格式（音频 wav，视频 mp4）再导入。',
    match:
      /Invalid data found|moov atom not found|could not find codec|Error opening input|Format not recognised|Unknown format|NoBackendError|LibsndfileError|not a valid|Unsupported (file|format|codec)|无法识别|无法读取|读不出|不是有效的/i,
  },
  {
    what: '素材里没有可用的声音（全是静音，或声音数据无效）',
    next: '把这份素材换成有声音的，或删掉它。',
    match: /全是静音|只有静音/i,
  },
  {
    // 计算出错，不是素材的问题：不能说成“没有声音”让人删掉好素材。
    what: '计算算出了无效数值（不是素材没有声音）',
    next: '重试一次；反复出现就换一份素材，或先跳过这一步，再把日志发给开发者。',
    match: /not finite everywhere|无效数值|\bNaN\b/i,
  },
  {
    what: '素材太短，没有切出可用的片段',
    next: '补充更长或更多的素材，再重新清洗。',
    match: /too short|太短|没有得到任何切片|没有任何切片|没有产出任何音频|no (valid )?slices/i,
  },
]

// 本身就是写给人看的错误码以外，这些错误码的信息是脚本或异常的原文，说不清原因时按未知错误处理。
const rawCodes = new Set([
  'task_failed',
  'internal_error',
  'command_failed',
  'gsv_script_failed',
  'gsv_request_failed',
  'gsv_unavailable',
  'rvc_script_failed',
  'preprocess_failed',
  'plugin_start_failed',
])

const UNKNOWN_NEXT = '点“看日志”查看详情，或重试。'

// 脚本输出的结尾通常才有真正的原因，信息里和输出里一起找。
function evidence(message: string, details: Record<string, unknown> | undefined): string {
  const parts = [message]
  for (const key of ['stderr', 'stdout', 'reason']) {
    const value = details?.[key]
    if (typeof value === 'string') parts.push(value)
  }
  return parts.join('\n')
}

function findCause(text: string): Cause | undefined {
  return causes.find((cause) => cause.match.test(text))
}

/**
 * 只有一段文字的错误（例如某一句合成失败的原因）怎么说。
 * 认得出原因的换成人话；全是中文的本来就是写给人看的，原样说；夹着英文异常的认不出，写未知错误。
 */
export function explainText(text: string, where = ''): ErrorExplanation {
  const cause = findCause(text)
  if (cause) return { what: `${where}${cause.what}`, next: cause.next, known: true }
  if (/[\u4e00-\u9fff]/.test(text) && !/[A-Za-z]{4,}/.test(text)) {
    return { what: `${where}${text}`, next: '按提示改好后，重新生成。', known: true }
  }
  return { what: `${where}出了未知错误`, next: UNKNOWN_NEXT, known: false }
}

// 清洗的出错信息自带“某步在某文件出错：”，取出这一步和这个文件。
function locationOf(message: string): { step: string; file: string; text: string } | null {
  const found = /^(.+?)在“(.+?)”出错/.exec(message)
  return found ? { step: found[1]!, file: found[2]!, text: found[0] } : null
}

/** 任务失败时对用户说的话；任务没有出错为 null。 */
export function explainTaskError(task: Task): ErrorExplanation | null {
  const error = task.error
  if (!error) return null
  const failedStep = task.steps.find((step) => step.status === 'failed')?.name
  const where = failedStep ? `${failedStep}出错：` : ''
  const text = evidence(error.message, error.details)

  if (error.code === 'interrupted') {
    return { what: '任务被中断了（后端重启或插件被关闭）', next: '点重试，从没做完的那一步继续。', known: true }
  }

  // 清洗：写明哪一步、哪个文件，再写原因；认不出原因就说这一步在这个文件上出了未知错误，原文只在日志里。
  const location = locationOf(error.message)
  if (location) {
    const cause = findCause(text)
    if (cause) return { what: `${location.text}：${cause.what}`, next: `${cause.next}排除后从这一步继续。`, known: true }
    return { what: `${location.step}在“${location.file}”出了未知错误`, next: UNKNOWN_NEXT, known: false }
  }

  const cause = findCause(text)
  if (cause) return { what: `${where}${cause.what}`, next: cause.next, known: true }

  if (rawCodes.has(error.code)) {
    return { what: `${failedStep ?? ''}出了未知错误`, next: UNKNOWN_NEXT, known: false }
  }
  // 其余是业务错误，信息本来就是写给人看的。
  return { what: error.message, next: '按提示处理后，点重试。', known: true }
}

// ---- 剩余时间 ----

/** 进度不足这个比例，估出来的剩余时间不可信，不显示。 */
const MIN_FRACTION = 0.05
/** 刚开始这几秒，同样不显示。 */
const MIN_ELAPSED_SECONDS = 3

/**
 * 剩余秒数：按已用时间和完成比例线性估算。
 * 任务不在运行、没有开始时间、进度不足 5% 或刚开始时为 null。
 */
export function taskRemainingSeconds(task: Task, now: number): number | null {
  if (task.status !== 'running' || !task.startedAt) return null
  const percent = taskOverallPercent(task)
  if (percent === null) return null
  const fraction = percent / 100
  const elapsed = (now - Date.parse(task.startedAt)) / 1000
  if (fraction < MIN_FRACTION || elapsed < MIN_ELAPSED_SECONDS || fraction >= 1) return null
  return Math.round((elapsed / fraction) * (1 - fraction))
}

/** 剩余时间的说法：“约剩 15 秒”“约剩 4 分钟”“约剩 1 小时 30 分钟”。 */
export function formatRemaining(seconds: number): string {
  // 不到一分钟按 5 秒进位，进位到整分钟就说 1 分钟。
  const rounded = Math.max(5, Math.ceil(seconds / 5) * 5)
  if (rounded < 60) return `约剩 ${rounded} 秒`
  if (seconds < 3600) return `约剩 ${Math.ceil(seconds / 60)} 分钟`
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.round((seconds % 3600) / 60)
  return minutes ? `约剩 ${hours} 小时 ${minutes} 分钟` : `约剩 ${hours} 小时`
}

// ---- 日志滚动 ----

/** 日志有新内容时要不要跟着滚到底：停在底部附近就跟着，用户往上翻了就不动。 */
export function shouldFollowLog(box: { scrollTop: number; clientHeight: number; scrollHeight: number }): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= 24
}
