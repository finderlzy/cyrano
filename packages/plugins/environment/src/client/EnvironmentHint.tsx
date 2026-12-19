// 顶栏上的计算端提示：计算端没就绪时显示一个小提示，点了去设置页；就绪后不显示。
// 不再一打开就把用户带到设置页，免得新用户第一眼看不到配音页。
import { useEffect, useState } from 'react'
import type { Context } from 'cordis'
import type { EnvironmentStatus } from '@cyrano/shared'

// 计算端可能稍后才起来，隔一会儿再看一次。
const POLL_MS = 15_000

export function EnvironmentHint({ ctx }: { ctx: Context }) {
  const [ready, setReady] = useState(true)

  useEffect(() => {
    let alive = true
    const check = async () => {
      try {
        const response = await fetch('/api/environment')
        if (!response.ok) return
        const status = (await response.json()) as EnvironmentStatus
        if (alive) setReady(status.status === 'ready')
      } catch {
        // 读不到就保持原样，页面本身仍然可用。
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  if (ready) return null
  return (
    <button type="button" className="button env-hint" data-testid="environment-hint" onClick={() => ctx.shell.navigate('/settings')}>
      计算端还没就绪，去设置 →
    </button>
  )
}
