// 设置页的计算端一行：地址 · 连接状态 [修改] [重新检测]。
// 改地址在下面展开，输入框从不回填口令；保存后立即连一次，把结果告诉用户。连不上也已经保存。
import { useEffect, useRef, useState } from 'react'
import type { ComputeAddressInfo, EnvironmentStatus } from '@cyrano/shared'
import { ApiError, apiGet, apiRequest } from '@cyrano/client-util'
import { connectionLabel } from './view'

const resultText: Record<ComputeAddressInfo['result'], string> = {
  ok: '已保存，连上了。',
  unreachable: '已保存，但连不上这个地址。请检查地址是否完整，或计算端是否还在运行。',
  required: '已保存，但这个地址需要口令。请把地址后面的 # 和口令一起填上。',
  denied: '已保存，但口令不对。请重新复制完整的地址。',
}

function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

function statusClass(state: EnvironmentStatus['steps'][number]['status']): string {
  if (state === 'done') return 'status status-ok'
  if (state === 'failed') return 'status status-danger'
  if (state === 'running') return 'status status-warn'
  return 'status'
}

export function AddressForm({
  url,
  connection,
  checking,
  onRecheck,
  onSaved,
}: {
  /** 环境状态里报告的地址；读不到计算端信息时也拿它垫底。 */
  url: string | null
  connection: EnvironmentStatus['steps'][number] | undefined
  checking: boolean
  onRecheck(): void
  onSaved(): void
}) {
  const [info, setInfo] = useState<ComputeAddressInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<ComputeAddressInfo['result'] | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    apiGet<ComputeAddressInfo>('/api/environment/compute').then(
      (next) => alive.current && setInfo(next),
      (reason) => alive.current && setError(messageOf(reason)),
    )
    return () => {
      alive.current = false
    }
  }, [])

  const save = async (address: string) => {
    setBusy(true)
    setError(null)
    setOutcome(null)
    try {
      const next = await apiRequest<ComputeAddressInfo>('/api/environment/compute', { method: 'PUT', body: JSON.stringify({ address }) })
      if (!alive.current) return
      setInfo(next)
      setOutcome(next.result)
      setEditing(false)
      setText('')
      onSaved()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const displayUrl = url ?? info?.url

  return (
    <div data-testid="compute-address">
      <div className="lrow compute-row" data-testid="env-step-compute" data-status={connection?.status ?? 'pending'}>
        <span>计算端：</span>
        <span className="mono" data-testid="env-url">
          {displayUrl ?? '计算端插件没有开着'}
        </span>
        {info?.hasToken ? (
          <span className="status status-ok" data-testid="compute-address-token">
            已带口令
          </span>
        ) : null}
        {connection ? (
          <>
            <span className="muted">·</span>
            <span className={statusClass(connection.status)} data-testid="env-step-compute-status">
              {connectionLabel(connection.status)}
            </span>
          </>
        ) : null}
        <span className="grow" />
        <button type="button" className="button" data-testid="compute-address-edit" onClick={() => setEditing(true)}>
          修改
        </button>
        <button type="button" className="button" data-testid="env-check" disabled={checking} onClick={onRecheck}>
          重新检测
        </button>
      </div>

      {editing ? (
        <div className="lrow-note stack">
          <input
            className="input mono"
            data-testid="compute-address-input"
            placeholder="https://xxxx.trycloudflare.com#口令"
            value={text}
            onChange={(event) => setText(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <div className="muted small">
            用别处（比如 Kaggle）的计算端时，把它给出的整串地址粘贴到这里，包括 # 和后面的口令。保存后立刻生效，不用重启。
          </div>
          <div className="row-wrap">
            <button type="button" className="button" data-testid="compute-address-save" disabled={busy || !text.trim()} onClick={() => void save(text)}>
              保存
            </button>
            <button type="button" className="button" disabled={busy} onClick={() => setEditing(false)}>
              取消
            </button>
            {info?.source === 'saved' ? (
              <button type="button" className="button" data-testid="compute-address-reset" disabled={busy} onClick={() => void save('')}>
                恢复默认
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {outcome ? (
        <div className={`notice lrow-note ${outcome === 'ok' ? 'notice-ok' : 'notice-warn'}`} data-testid="compute-address-result" data-result={outcome}>
          {resultText[outcome]}
        </div>
      ) : null}
      {error ? (
        <div className="notice notice-error lrow-note" data-testid="compute-address-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
