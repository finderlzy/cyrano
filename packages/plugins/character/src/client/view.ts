// 角色页面用的显示文字，与界面分开，方便单独测试。
import { ApiError } from '@cyrano/client-util'
import type { Language } from '@cyrano/shared'

export const languageLabels: Record<Language, string> = { zh: '中文', ja: '日语' }

export function languageLabel(language: Language): string {
  return languageLabels[language] ?? language
}

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/** 在同一次浏览里跳地址，不刷新页面；外壳和各页面都监听 popstate，跳完自己跟着换。 */
export function navigateTo(path: string): void {
  window.history.pushState(null, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}
