// 配音页上的两个扩展位置：台词来源放导入界面，声音来源放工程默认设置和逐句面板里的声音控件。
// 约定和训练页上的数据集区域相同：配音页只把当前工程和台词告诉放进来的界面，不引用来源插件的代码。
import type { ComponentType } from 'react'
import type { DubbingDetail, DubbingLine } from '@cyrano/shared'

export interface DubbingImportProps {
  dubbing: DubbingDetail
  /** 导入成功后让配音页重新读工程和台词表。 */
  onImported(): void
  /** 来源要经任务才能出台词（例如识别）时，把任务编号交给配音页，让页面显示进度，任务结束后自动刷新。 */
  onTask?(taskId: number, title: string): void
}

export interface DubbingVoiceDefaultsProps {
  dubbing: DubbingDetail
  /** 改了工程的默认模型、参考音频或变声设置后让配音页重新读。 */
  onChanged(): void
}

export interface DubbingLineVoiceProps {
  dubbing: DubbingDetail
  line: DubbingLine
  /** 选这一句要用的模型、参考音频等；改完让配音页重新读。改动不自动补合成，由“生成所有需要重新生成的”统一做。 */
  onChanged(): void
  /** 页面正在跑合成或导出任务时不能改，控件要灰掉。 */
  disabled: boolean
}

/** 一个台词来源的客户端部分。 */
export interface DubbingLineSourceClient {
  Import: ComponentType<DubbingImportProps>
}

/** 一个声音来源的客户端部分。 */
export interface DubbingVoiceSourceClient {
  /** 顶部“更改”里的工程默认设置：默认模型和参考音频、变声设置。 */
  Defaults: ComponentType<DubbingVoiceDefaultsProps>
  /** 逐句面板里选了这类出声方式时才出现的控件：模型、参考音频、语速。 */
  Line: ComponentType<DubbingLineVoiceProps>
}

export interface DubbingLineSourceArea {
  add(sourceId: string, client: DubbingLineSourceClient): void
  get(sourceId: string): DubbingLineSourceClient | undefined
  subscribe(listener: () => void): () => void
}

export interface DubbingVoiceSourceArea {
  add(sourceId: string, client: DubbingVoiceSourceClient): void
  get(sourceId: string): DubbingVoiceSourceClient | undefined
  subscribe(listener: () => void): () => void
}

declare module 'cordis' {
  interface Context {
    dubbingLineSources: DubbingLineSourceArea
    dubbingVoiceSources: DubbingVoiceSourceArea
  }
}
