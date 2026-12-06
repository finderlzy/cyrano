// 角色页上试变声的显示规则，与界面分开，方便单独测试。
import { rvcPitchShiftRange, type RvcInference } from '@cyrano/shared'
import { ApiError } from '@cyrano/client-util'

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

const signed = (value: number) => (value > 0 ? `+${value}` : String(value))

/** 变调的来源说明：实际用的值、建议值，以及算出建议值的两个音高中位数。 */
export function pitchSummary(inference: RvcInference): string {
  const used = inference.pitchShift === null ? '自动（待量出）' : signed(inference.pitchShift)
  const how = inference.pitchShiftAuto ? '自动' : '手填'
  const suggested = inference.suggestedPitchShift === null ? '无建议值' : `建议 ${signed(inference.suggestedPitchShift)}`
  const hz = (value: number | null) => (value === null ? '无' : `${value.toFixed(0)} Hz`)
  return `变调 ${used}（${how}，${suggested}；输入 ${hz(inference.inputPitchMedian)}，模型 ${hz(inference.modelPitchMedian)}）`
}

/** 变调框下面的提示：留空时说明怎么自动取，填了就按填的。 */
export function pitchHint(input: string, modelPitchMedian: number | null): string {
  const range = `正数升调，范围 ${rvcPitchShiftRange.min} 到 ${rvcPitchShiftRange.max}。`
  if (input.trim() !== '') return `按填的变调 ${input.trim()} 变声，不用建议值。${range}`
  if (modelPitchMedian) {
    return `变调留空：变声前量输入的音高，与模型的 ${modelPitchMedian.toFixed(0)} Hz 比较，自动取建议变调。${range}`
  }
  return `变调留空：这个模型没有音高记录，没有建议值，按不变调（0）处理；输入和模型音高差得远时请手填。${range}`
}

/** 试变声用哪个模型：点了某一行“试听”的那个优先，其次默认，再其次第一个。 */
export function trialModelChoice(models: Array<{ id: number; isDefault: boolean }>, asked: number | null): number | null {
  if (asked !== null && models.some((model) => model.id === asked)) return asked
  return models.find((model) => model.isDefault)?.id ?? models[0]?.id ?? null
}
