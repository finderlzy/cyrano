// 发起任务的按钮旁边的计算端状态：读环境状态（设置页用的同一个接口），按 computeHint 的规则显示。
// 用法：const compute = useComputeHint()，按钮加 disabled={compute.blocked}，旁边放 <ComputeHintView hint={compute.hint} />。
// 只在需要关注时轮询：连不上、显卡检查中；其余状态读一次就够（显卡检查只在计算端启动时做一次）。
import { useEffect, useRef, useState } from 'react'
import type { EnvironmentStatus } from '@cyrano/shared'
import { COMPUTE_CHECK_WAIT_MS, computeHint, type ComputeHint } from './compute-hint'
import { apiGet } from './index'

const POLL_MS = 3000

export interface UseComputeHint {
  hint: ComputeHint | null
  /** 按钮要不要禁用。 */
  blocked: boolean
}

export function useComputeHint(): UseComputeHint {
  const [status, setStatus] = useState<EnvironmentStatus | null>(null)
  const [tooLong, setTooLong] = useState(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = async () => {
    try {
      const next = await apiGet<EnvironmentStatus>('/api/environment')
      if (alive.current) setStatus(next)
    } catch {
      // 读不到后端就保持原样，不在按钮旁边报另一种错。
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const checking = status?.gpu?.state === 'checking'
  const offline = status !== null && (status.status === 'not_ready' || status.computeUrl === null)
  const polling = checking || offline

  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(timer)
  }, [polling])

  // 检查超过一段时间就放行；检查结束后清零，下次再检查重新计时。
  useEffect(() => {
    if (!checking) {
      setTooLong(false)
      return
    }
    const timer = setTimeout(() => setTooLong(true), COMPUTE_CHECK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [checking])

  const hint = computeHint(status, tooLong)
  return { hint, blocked: hint?.blocked ?? false }
}

// 去设置页：和外壳的 navigate 一样，改地址后发一个 popstate。
function goSettings(event: { preventDefault(): void }) {
  event.preventDefault()
  window.history.pushState(null, '', '/settings')
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function ComputeHintView({ hint }: { hint: ComputeHint | null }) {
  if (!hint) return null
  return (
    <span className="compute-hint muted small" data-testid="compute-hint" role="status">
      {hint.spinning ? <span className="spinner" aria-hidden="true" /> : null}
      {hint.text}
      {hint.settingsLink ? (
        <>
          {' '}
          <a href="/settings" data-testid="compute-hint-link" onClick={goSettings}>
            去设置页
          </a>
        </>
      ) : null}
    </span>
  )
}
