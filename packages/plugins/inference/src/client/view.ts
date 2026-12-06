// 推理页用的逻辑和显示文字，与界面分开，方便单独测试。
import { ApiError } from '@cyrano/client-util'
import type { InferenceLanguage, InferenceParam } from '@cyrano/shared'

/** 默认选中：沿用上次的选择；上次的已经不在了或没有上次，选第一个。 */
export function defaultSelection(items: Array<{ id: number }>, last: number | null): number | null {
  if (last !== null && items.some((item) => item.id === last)) return last
  return items[0]?.id ?? null
}

const languageLabels: Record<InferenceLanguage, string> = { zh: '中文', ja: '日语', auto: '自动识别' }

export function inferenceLanguageLabel(language: InferenceLanguage): string {
  return languageLabels[language] ?? language
}

/** 参数值按步长的精度显示，例如步长 0.05 就保留两位小数。 */
export function formatParamValue(value: number, step: number): string {
  const decimals = (String(step).split('.')[1] ?? '').length
  return value.toFixed(decimals)
}

/** 要发给后端的参数：只发改过的、且后端还列着的；没改的由后端取默认值。 */
export function requestParams(values: Record<string, number>, params: InferenceParam[]): Record<string, number> {
  const result: Record<string, number> = {}
  for (const param of params) {
    const value = values[param.name]
    if (value !== undefined && value !== param.default) result[param.name] = value
  }
  return result
}

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * 试听用哪个模型：点了某一行的“试听”就用它；没点就先用默认模型，没有默认就沿用上次的，再没有就第一个。
 * 点的或上次的已经不在了，当作没有。
 */
export function trialModelChoice(models: Array<{ id: number; isDefault: boolean }>, asked: number | null, last: number | null): number | null {
  const has = (id: number | null) => id !== null && models.some((model) => model.id === id)
  if (has(asked)) return asked
  const preferred = models.find((model) => model.isDefault)?.id
  if (preferred !== undefined) return preferred
  if (has(last)) return last
  return models[0]?.id ?? null
}

/** 试听的例句：按选的语言给一句；自动识别时给一句中文。 */
export function trialSentence(language: InferenceLanguage): string {
  return language === 'ja' ? '今日はいい天気ですね。' : '今天天气真好。'
}
