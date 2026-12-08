// 计算端地址的修改表单：显示现在用的地址（口令遮住，只说“已带口令”），可以改成别的，或恢复默认。
// 输入框从不回填口令；保存后立即连一次，把结果告诉用户。连不上也已经保存。
import { useEffect, useRef, useState } from 'react'
import type { ComputeAddressInfo } from '@cyrano/shared'
import { ApiError, apiGet, apiRequest } from '@cyrano/client-util'

const sourceText: Record<ComputeAddressInfo['source'], string> = {
  saved: '在这里设置的',
  configured: '部署时给定的',
  default: '本机默认的',
}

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

export function AddressForm({ onSaved }: { onSaved: () => void }) {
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

  return (
    <div className="lrow-note" data-testid="compute-address">
      <div>
        <span className="muted">现在用的是{info ? sourceText[info.source] : ''}地址：</span>
        <span className="mono" data-testid="compute-address-url">
          {info?.url ?? '读取中…'}
        </span>
        {info?.hasToken ? (
          <span className="status status-ok" data-testid="compute-address-token">
            已带口令
          </span>
        ) : null}
      </div>
      {editing ? (
        <div>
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
          <button
            type="button"
            className="button"
            data-testid="compute-address-save"
            disabled={busy || !text.trim()}
            onClick={() => void save(text)}
          >
            保存
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => setEditing(false)}>
            取消
          </button>
        </div>
      ) : (
        <div>
          <button type="button" className="button" data-testid="compute-address-edit" onClick={() => setEditing(true)}>
            修改地址
          </button>
          {info?.source === 'saved' ? (
            <button
              type="button"
              className="button"
              data-testid="compute-address-reset"
              disabled={busy}
              onClick={() => void save('')}
            >
              恢复默认
            </button>
          ) : null}
        </div>
      )}
      {outcome ? (
        <div className={outcome === 'ok' ? 'notice notice-ok' : 'notice notice-warn'} data-testid="compute-address-result" data-result={outcome}>
          {resultText[outcome]}
        </div>
      ) : null}
      {error ? (
        <div className="notice notice-error" data-testid="compute-address-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
