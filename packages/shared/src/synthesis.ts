// 合成语言的判断，推理和配音共用。
// GSV 的 zh 本身就是中英混合，ja 是日英混合，所以只需看有没有假名：有假名用 ja，其余用 zh。
import type { Language } from './character'

/** 有平假名或片假名（぀-ヿ）就用日语，其余用中文。 */
export function detectSynthesisLanguage(text: string): Language {
  return /[\u3040-\u30ff]/.test(text) ? 'ja' : 'zh'
}
