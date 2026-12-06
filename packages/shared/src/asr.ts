// 语音识别插件对外的服务：识别一段音频，按句给出时间和文字。
// 数据集清洗里的识别是它的另一个用法（只要文字），那条路径不经过这里。
import type { Language } from './character'

/** 识别出的一句，时间是秒。 */
export interface AsrSegment {
  start: number
  end: number
  text: string
}

export interface AsrTranscribeInput {
  /** 宿主上的音频文件，16 kHz 单声道 WAV。 */
  audio: string
  language: Language
  signal?: AbortSignal
  onLine?: (line: string) => void
  onProgress?: (fraction: number) => void
}

export interface AsrService {
  /** 经计算端在清洗环境里识别；按开始时间排好，空文字的句子已去掉。 */
  transcribe(input: AsrTranscribeInput): Promise<AsrSegment[]>
}

declare module 'cordis' {
  interface Context {
    asr: AsrService
  }
}
