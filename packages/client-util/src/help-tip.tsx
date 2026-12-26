// 问号说明：平时只显示一个小问号，悬停或聚焦时用浮层显示说明文字。
// 纯样式控制显隐，不用浏览器自带的 title；手机上点一下让小问号获得焦点也能看到。
import type { ReactNode } from 'react'

export function HelpTip({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <span className="help-tip" tabIndex={0} data-testid={testid}>
      <span className="help-tip-icon" aria-label="说明">
        ?
      </span>
      <span className="help-tip-bubble" role="tooltip">
        {children}
      </span>
    </span>
  )
}
