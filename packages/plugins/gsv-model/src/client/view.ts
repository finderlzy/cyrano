// GSV 模型页用的显示文字，与界面分开，方便单独测试。
import { ApiError } from '@cyrano/client-util'
import { REFERENCE_MAX_SECONDS, REFERENCE_MIN_SECONDS, type Language, type Reference, type Slice, type VoiceModel } from '@cyrano/shared'
import type { BlockReport } from '@cyrano/client-util'

export const languageLabels: Record<Language, string> = { zh: '中文', ja: '日语' }

export function languageLabel(language: Language): string {
  return languageLabels[language] ?? language
}

/** 时长：最多两位小数，去掉多余的零。 */
export function durationLabel(seconds: number): string {
  return `${Number(seconds.toFixed(2))} 秒`
}

export function referenceSourceLabel(source: Reference['source']): string {
  return source === 'slice' ? '来自数据集切片' : '上传'
}

export function modelSourceLabel(source: VoiceModel['source']): string {
  return source === 'trained' ? '训练得到' : '导入'
}

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/** 模型表里名字下面的小字：模型版本、来源，有备注时带上备注。 */
export function modelDetail(model: VoiceModel): string {
  const source = model.source === 'trained' ? '训练' : '导入'
  return [model.version, source, model.note].filter(Boolean).join(' · ')
}

/** 模型这一步里 GSV 这一块：有模型就算完成，没有就是可以做的。训练中由训练插件另外报告。 */
export function gsvModelReport(modelCount: number): Pick<BlockReport, 'state'> {
  return modelCount > 0 ? { state: 'done' } : { state: 'active' }
}

/** 参考音频这一步：登记了一条就算完成；没有就去挑切片或直接上传，不要求先有模型。 */
export function referenceReport(referenceCount: number): BlockReport {
  if (referenceCount > 0) return { state: 'done', summary: `${referenceCount} 条` }
  return { state: 'active' }
}

/** 参考音频的显示名：用备注；老数据没有备注就按顺序叫“参考 N”。 */
export function referenceName(reference: Pick<Reference, 'note'>, index: number): string {
  return reference.note.trim() || `参考 ${index + 1}`
}

/** 能从切片里挑来当参考音频的：已校对、没剔除、文本非空、时长在 3 到 10 秒之间。 */
export function canBeReference(slice: Pick<Slice, 'reviewed' | 'excluded' | 'duration' | 'text'>): boolean {
  return (
    slice.reviewed &&
    !slice.excluded &&
    slice.text.trim() !== '' &&
    slice.duration >= REFERENCE_MIN_SECONDS &&
    slice.duration <= REFERENCE_MAX_SECONDS
  )
}

export function referenceCandidates(slices: Slice[]): Slice[] {
  return slices.filter(canBeReference)
}
