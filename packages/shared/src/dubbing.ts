// 配音插件对外的数据形状和服务。
// 台词来源和声音来源是配音插件定义的两个扩展点：别的插件往里登记，配音插件不知道背后是 srt 还是 GSV。
import type { Language } from './character'
import type { TaskStatus } from './task'

/** 工程类型：subtitle 字幕配音，voice 变声配音。 */
export type DubbingKind = 'subtitle' | 'voice'
export const dubbingKinds: readonly DubbingKind[] = ['subtitle', 'voice']

/**
 * 材料：配音从手里的什么开始，它决定工程类型、台词从哪来、默认怎么出声、能导出什么。
 * video-voice 视频里有自己念的台词；video-subtitle 视频加字幕；audio 一段自己念的音频；script 一篇文稿。
 */
export type DubbingMaterial = 'video-voice' | 'video-subtitle' | 'audio' | 'script'
export const dubbingMaterials: readonly DubbingMaterial[] = ['video-voice', 'video-subtitle', 'audio', 'script']

/** 出声方式：界面上只有变声、TTS、静音三种说法，不出现引擎名。 */
export type VoiceCategory = 'convert' | 'tts' | 'silent'
export const voiceCategoryLabels: Record<VoiceCategory, string> = { convert: '变声', tts: 'TTS', silent: '静音' }

/** 导出的文件种类。 */
export type DubbingExportKind = 'video' | 'audio' | 'subtitle'

/** 每种材料固定的事实，前后端共用。 */
export interface DubbingMaterialFacts {
  /** 工程类型。 */
  kind: DubbingKind
  /** 有没有画面。 */
  hasVideo: boolean
  /** 默认怎么出声。 */
  defaultVoice: 'convert' | 'tts'
  /** 台词从哪来：audio 识别，file 导入字幕，text 按句拆文稿。 */
  lineSourceInput: 'audio' | 'file' | 'text'
  exportKinds: readonly DubbingExportKind[]
}

export const dubbingMaterialFacts: Record<DubbingMaterial, DubbingMaterialFacts> = {
  'video-voice': { kind: 'voice', hasVideo: true, defaultVoice: 'convert', lineSourceInput: 'audio', exportKinds: ['video', 'audio', 'subtitle'] },
  'video-subtitle': { kind: 'subtitle', hasVideo: true, defaultVoice: 'tts', lineSourceInput: 'file', exportKinds: ['video', 'audio', 'subtitle'] },
  audio: { kind: 'voice', hasVideo: false, defaultVoice: 'convert', lineSourceInput: 'audio', exportKinds: ['audio', 'subtitle'] },
  script: { kind: 'subtitle', hasVideo: false, defaultVoice: 'tts', lineSourceInput: 'text', exportKinds: ['audio', 'subtitle'] },
}

/** 句子之间留的空，秒：文稿工程里每句依次往后排时用。 */
export const SCRIPT_LINE_GAP = 0.3
/** TTS 语速的范围，语速插件的参数用同一份。 */
export const ttsSpeedRange = { min: 0.6, max: 1.65, step: 0.05, default: 1 } as const
/** 每句最多保留几版生成的音频。 */
export const MAX_LINE_VERSIONS = 5

/** 声音来源的类型对应的出声方式：整条音轨变声是变声，逐句合成是 TTS。 */
export function voiceCategoryOfScope(scope: 'line' | 'track'): 'convert' | 'tts' {
  return scope === 'track' ? 'convert' : 'tts'
}

/** 声音来源里内置的静音：这句不放配音，原音轨照常。 */
export const silentVoiceSource = 'silent'

/**
 * 一句台词的状态。
 * silent 静音；pending 还没合成；synthesizing 正在合成；ready 可以导出；
 * stale 合成时的文字、模型或参考音频变了；missing 模型或参考音频不在了。
 */
export type DubbingLineState = 'silent' | 'pending' | 'synthesizing' | 'ready' | 'stale' | 'missing'
export const dubbingLineStates: readonly DubbingLineState[] = ['silent', 'pending', 'synthesizing', 'ready', 'stale', 'missing']

/** 一句已过期的原因：改了文字、换了声音、换了模型、换了参考音频、换了变声设置。 */
export type DubbingStaleReason = 'text' | 'voice' | 'model' | 'reference' | 'conversion'

/** 变声的结果：实际变调、建议值和两个音高中位数（赫兹）。 */
export interface DubbingConversionResult {
  pitchShift: number
  suggestedPitchShift: number | null
  inputPitchMedian: number | null
  modelPitchMedian: number | null
}

/** 变声配音工程最近一次变声的情况，随工程保留。 */
export interface DubbingConversion extends DubbingConversionResult {
  /** 这次变声用的设置还是不是工程现在的设置；换了模型或变调就是 false，要重新变声。 */
  current: boolean
}

/** 一个出声方式和它的界面叫法。 */
export interface VoiceCategoryOption {
  category: VoiceCategory
  label: string
}

/** 工程统计，界面左栏直接显示。 */
export interface DubbingStats {
  lineCount: number
  /** 总时长，秒。 */
  duration: number
  /** 字数，不算空白。 */
  charCount: number
  /** 各状态各几句。 */
  states: Record<DubbingLineState, number>
  /** 各出声方式各几句；没有可用来源、说不清出声方式的句子不计。 */
  voices: Record<VoiceCategory, number>
}

/** 工程列表和详情共有的部分。 */
export interface DubbingProject {
  id: number
  title: string
  kind: DubbingKind
  material: DubbingMaterial
  /** 有没有画面：两种视频材料为 true。 */
  hasVideo: boolean
  /** 台词的语言；文稿新建时选，其余取角色的语言。 */
  language: Language
  /** 工程默认怎么出声：没设过时按材料；两种都没有可用来源时为 null。 */
  defaultVoice: 'convert' | 'tts' | null
  defaultVoiceLabel: string | null
  /** 现在能选的出声方式，按材料和已启用的声音来源算。 */
  voiceCategories: VoiceCategoryOption[]
  /** 能导出哪几种文件。 */
  exportKinds: DubbingExportKind[]
  stats: DubbingStats
  /** 现在需要重新生成的句数。 */
  regenerateCount: number
  /** 正在排队或运行的合成、识别或导出任务。 */
  activeTaskId: number | null
  characterId: number
  /** 工程的默认模型和参考音频；每句可以单独换。 */
  modelId: number | null
  referenceId: number | null
  /** 变声配音：整条音轨变声用的模型；字幕配音和没选时为 null。 */
  conversionModelId: number | null
  /** 变声配音：变调（半音）；null 表示自动，按建议值。 */
  pitchShift: number | null
  /** TTS 语速倍数，整个工程共用；null 为原速。只影响之后生成的句子，不让已生成的过期。 */
  speed: number | null
  /** 最近一次变声的情况；还没变过声为 null。 */
  conversion: DubbingConversion | null
  videoName: string
  /** 秒。 */
  duration: number
  lineCount: number
  /** 已合成且没过期的句子。 */
  readyLineCount: number
  /** 还不能出声的句子：没合成、过期或缺少模型参考音频。 */
  incompleteLineCount: number
  overlapCount: number
  createdAt: string
  updatedAt: string
}

/** 时间轴上一句的轮廓，一次返回，页面不用读全表就能画。 */
export interface DubbingTimelineEntry {
  id: number
  index: number
  start: number
  end: number
  state: DubbingLineState
  overlap: boolean
}

/** 工程详情：比列表多一条时间轴。 */
export interface DubbingDetail extends DubbingProject {
  timeline: DubbingTimelineEntry[]
}

/** 一句台词。 */
export interface DubbingLine {
  id: number
  dubbingId: number
  index: number
  /** 秒。 */
  start: number
  end: number
  text: string
  /** null 跟随默认声音来源，silent 静音，或者某个声音来源的编号。 */
  voice: string | null
  /** 实际用来合成的声音来源；不能合成时为 null。 */
  voiceSource: string | null
  voiceSourceTitle: string | null
  /** 这一句自己的选择；null 跟随工程默认。 */
  modelId: number | null
  referenceId: number | null
  /** 按这一句和工程默认算出的实际选择。 */
  effectiveModelId: number | null
  effectiveReferenceId: number | null
  state: DubbingLineState
  /** 已过期时变了哪几项，以及界面用的话（“改了文字”）；不是已过期时为空和 null。 */
  staleReasons: DubbingStaleReason[]
  staleLabel: string | null
  /** 这一句自己选的出声方式，null 是跟随工程默认。 */
  voiceCategory: VoiceCategory | null
  /** 实际的出声方式；没有可用来源时为 null。 */
  category: VoiceCategory | null
  categoryLabel: string | null
  /** 现在能不能（重新）合成。 */
  synthesizable: boolean
  /** 现在是不是需要重新生成：没生成过、已过期或上次出错，且能合成。 */
  needsRegenerate: boolean
  /** 时间是估的：文稿里还没生成过的句子。 */
  estimated: boolean
  /** 当前选中的生成版本和留着几版。 */
  versionId: number | null
  versionCount: number
  /** 已合成音频的时长；没有为 null。 */
  audioDuration: number | null
  /** 已合成的音频盖到下一句的开始时间。 */
  overlap: boolean
  /** 不能合成时的原因，给人看。 */
  unavailableReason: string | null
  /** 生成出来但看着不对时的提示，例如“可能没念完”；没有问题为 null。 */
  warning: string | null
  /** 最近一次合成它的任务。 */
  taskId: number | null
  /** 这一句合成失败的原因。 */
  error: string | null
  updatedAt: string
}

/** 一句的一个生成版本。 */
export interface DubbingLineVersion {
  id: number
  lineId: number
  createdAt: string
  /** 秒。 */
  audioDuration: number
  /** 合成时用的文字。 */
  text: string
  category: VoiceCategory
  categoryLabel: string
  modelId: number | null
  referenceId: number | null
  /** 是不是当前选中的。 */
  selected: boolean
  /** 合成时的文字、声音、模型和参考音频和这一句现在相同，选它就能直接导出。 */
  matchesCurrent: boolean
}

/** GET /api/dubbings/materials 的一项。 */
export interface DubbingMaterialInfo {
  material: DubbingMaterial
  title: string
  description: string
  hasVideo: boolean
  defaultVoice: 'convert' | 'tts'
  exportKinds: DubbingExportKind[]
  available: boolean
  unavailableReason: string | null
}

/** 一份导出的文件。 */
export interface DubbingExportFile {
  kind: DubbingExportKind
  name: string
  /** 字节。 */
  size: number
  /** 下载地址，直接给链接用。 */
  url: string
}

/** 一次导出。 */
export interface DubbingExport {
  id: number
  dubbingId: number
  taskId: number
  status: TaskStatus
  /** 原音轨音量，0 到 2。 */
  originalVolume: number
  allowIncomplete: boolean
  /** 任务成功前为 null。 */
  files: DubbingExportFile[] | null
  createdAt: string
}

/** 台词来源解析出的一句。 */
export interface ParsedDubbingLine {
  /** 秒。 */
  start: number
  end: number
  text: string
}

/** 台词来源解析的结果。skipped 是解析出来但内容为空、被跳过的条数。 */
export interface ParsedLineResult {
  lines: ParsedDubbingLine[]
  skipped: number
}

/** 台词来源要什么：file 上传一份字幕文件来解析，text 把文稿拆成句子，audio 从材料的音轨识别生成。 */
export type LineSourceInput = 'file' | 'text' | 'audio'

/** GET /api/dubbings/line-sources 的一项。 */
export interface LineSourceInfo {
  id: string
  title: string
  description: string
  input: LineSourceInput
  /** 接受的文件扩展名，例如 .srt；从音轨识别的来源为空。 */
  extensions: string[]
  /** 提供它的插件。 */
  plugin: string | null
}

/** 从音轨识别台词时拿到的东西。 */
export interface LineRecognitionContext {
  dubbing: { id: number; characterId: number; language: Language }
  /** 宿主上的音轨：16 kHz 单声道 WAV，与视频等长。 */
  audio: string
  signal: AbortSignal
  /** 0 到 1。 */
  progress(fraction: number): void
  log(line: string): void
}

/**
 * 台词来源插件登记的东西。
 * input 为 file（默认）时实现 parse：把一份字幕文件解析成台词；
 * 解析失败自己抛带错误码和出错位置的错误，配音插件原样交给前端。
 * input 为 audio 时实现 recognize：从视频音轨识别出每句的时间和文字，在任务里运行。
 */
export interface LineSourceProvider {
  id: string
  title: string
  description: string
  input?: LineSourceInput
  extensions: string[]
  parse?(content: Buffer, fileName: string): ParsedLineResult
  /** input 为 text 时实现：把文稿拆成按先后排好的句子，没有时间。 */
  split?(text: string): string[]
  recognize?(context: LineRecognitionContext): Promise<ParsedLineResult>
}

/**
 * 声音来源按什么合成：line 逐句，由每句的模型和参考音频决定（GSV）；
 * track 整条音轨一次变完再按句切开，只看工程的变声设置，不看文字（RVC 变声）。
 */
export type VoiceSourceScope = 'line' | 'track'

/** GET /api/dubbings/voice-sources 的一项。 */
export interface VoiceSourceInfo {
  id: string
  title: string
  description: string
  scope: VoiceSourceScope
  /** 对应的出声方式：整条音轨变声是 convert，逐句合成是 tts。 */
  category: 'convert' | 'tts'
  categoryLabel: string
  plugin: string | null
}

/** 声音来源检查一句能不能合成时拿到的东西。 */
export interface VoiceCheckLine {
  id: number
  /** 工程引用的角色；模型和参考音频必须属于它。 */
  characterId: number
  text: string
  /**
   * 已按这一句和工程默认算好的选择。
   * 整条音轨变声的来源：modelId 是工程的变声模型，referenceId 是变声设置的修订号，不是参考音频。
   */
  modelId: number | null
  referenceId: number | null
}

/** 声音来源合成时拿到的一句。 */
export interface VoiceSynthesisLine extends VoiceCheckLine {
  index: number
  start: number
  end: number
}

/** 合成成功后记下的快照；之后任何一项变了，这句就算过期。 */
export interface VoiceSynthesisSnapshot {
  /** 声音来源的编号，例如 gsv。 */
  source: string
  text: string
  modelId: number | null
  referenceId: number | null
}

/** 变声配音工程的变声设置，整条音轨变声的来源读它。 */
export interface VoiceConversionSettings {
  modelId: number | null
  /** 变调（半音）；null 表示自动。 */
  pitchShift: number | null
  /** 设置的修订号：换模型或变调就加 1，用来判断以前变好的音轨还能不能用。 */
  revision: number
  /** 按现在的设置变好、还留着的整条音轨（宿主上的 WAV）；没有为 null。 */
  convertedTrack: string | null
}

/** 批量合成时声音来源拿到的东西。 */
export interface VoiceSynthesisContext {
  dubbing: { id: number; characterId: number; kind: DubbingKind; language: Language; speed: number | null; conversion: VoiceConversionSettings }
  /** 宿主上放中间文件的目录，任务结束后清掉。 */
  tmpDir: string
  /** 一批里的全部句子，按开始时间排好。 */
  lines: VoiceSynthesisLine[]
  /** 用户点名要重新生成（已经就绪的也重做）：来源不能拿旧结果充数。 */
  force: boolean
  signal: AbortSignal
  /** 按句数报进度，0 到 1。 */
  progress(fraction: number): void
  log(line: string): void
  /** 存下一句的音频和快照；写文件失败会抛错。 */
  save(lineId: number, audio: Buffer, snapshot: VoiceSynthesisSnapshot): Promise<void>
  /** 记下这一句失败的原因，继续后面的句子。 */
  fail(lineId: number, message: string): void
  /** 视频的音轨：16 kHz 单声道 WAV，没有时在宿主抽出来，返回宿主上的路径。 */
  track(): Promise<string>
  /** 存下整条音轨变声的结果和变声情况，返回留在宿主上的路径；file 会被移走。 */
  saveConverted(file: string, result: DubbingConversionResult): Promise<string>
}

/**
 * 声音来源插件登记的东西。
 * 一批句子只调一次 synthesize，由插件自己决定怎么在一次调用里逐句合成。
 */
export interface VoiceSourceProvider {
  id: string
  title: string
  description: string
  /** 默认 line。 */
  scope?: VoiceSourceScope
  /** 这句现在能不能合成。返回不能的原因；能合成返回 null。 */
  check(line: VoiceCheckLine): string | null
  /** 这个角色有没有能用的东西（模型、参考音频）；新建配音据此判断哪些材料现在能用。 */
  ready?(characterId: number): boolean
  /**
   * 角色的默认选择，新建配音和换角色时用：模型用角色的默认模型，没有默认就用最新的；没有模型时为 null。
   * 逐句合成的来源还给参考音频；整条音轨变声的来源只用 modelId（作为变声模型）。
   */
  defaults?(characterId: number): { modelId: number | null; referenceId: number | null }
  synthesize(context: VoiceSynthesisContext): Promise<void>
}

/** 配音插件提供的服务：两个扩展点的登记处。 */
export interface DubbingService {
  /** 登记台词来源。登记挂在调用方名下，调用方关闭时自动撤销。 */
  registerLineSource(provider: LineSourceProvider): void
  /** 登记声音来源。登记挂在调用方名下，调用方关闭时自动撤销。 */
  registerVoiceSource(provider: VoiceSourceProvider): void
  /** 当前的台词来源，按登记先后。 */
  lineSources(): LineSourceInfo[]
  /** 当前的声音来源，按登记先后。 */
  voiceSources(): VoiceSourceInfo[]
}

declare module 'cordis' {
  interface Context {
    dubbing: DubbingService
  }
}
