// 配音页上的两个扩展位置：台词来源放导入界面，声音来源放工程默认设置、声音栏摘要和逐句面板里的声音控件。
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
  /** 选这一句要用的模型、参考音频等；改完让配音页重新读。改动不自动补合成，由“生成剩下的 N 句”统一做。 */
  onChanged(): void
  /** 页面正在跑合成或导出任务时不能改，控件要灰掉。 */
  disabled: boolean
}

/** 声音栏要显示的一行：当前模型名、这个角色有几个模型、参考音频的说明。 */
export interface DubbingVoiceSummary {
  /** 数据读回来了没有；没读回来之前不显示“还没有模型”。 */
  loaded: boolean
  /** 当前工程实际会用的模型名；没选为 null。 */
  model: string | null
  /** 这个角色可选的模型数，用来判断要不要提示“还没有模型”。 */
  modelCount: number
  /** 参考音频的备注；没有备注时是文本前十几个字。变声没有参考音频，为 null。 */
  reference: string | null
}

export interface DubbingVoiceSummaryProps {
  dubbing: DubbingDetail
  report(summary: DubbingVoiceSummary): void
}

/** 一个台词来源的客户端部分。 */
export interface DubbingLineSourceClient {
  Import: ComponentType<DubbingImportProps>
}

/** 一个声音来源的客户端部分。 */
export interface DubbingVoiceSourceClient {
  /** 顶部“换声音”里的工程默认设置：默认模型和参考音频、变声设置。 */
  Defaults: ComponentType<DubbingVoiceDefaultsProps>
  /** 逐句面板里选了这类出声方式时才出现的控件：模型、参考音频、语速。 */
  Line: ComponentType<DubbingLineVoiceProps>
  /** 可选：把模型名、模型数、参考音频说明报告给声音栏，配音页不需要知道来源插件的接口。 */
  Summary?: ComponentType<DubbingVoiceSummaryProps>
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
