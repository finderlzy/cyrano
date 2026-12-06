// 设置页里的“模型”块：各按需下载的模型有没有下好、占多大，以及“现在全部下载”。
// 模型第一次用到时会自动下，这里是想提前下好（比如马上要断网）时用；下载在后台做，页面隔几秒读一次进度。
import { useEffect, useRef, useState } from 'react'
import type { ModelsOverview } from '@cyrano/shared'
import { ApiError, apiGet, apiRequest } from '@cyrano/client-util'
import { modelLabel, sizeText } from './view'

const POLL_MS = 2000

function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

export function ModelsBlock() {
  const [overview, setOverview] = useState<ModelsOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = async () => {
    const next = await apiGet<ModelsOverview>('/api/environment/models')
    if (alive.current) setOverview(next)
  }

  useEffect(() => {
    load().catch((reason) => alive.current && setError(messageOf(reason)))
  }, [])

  const running = overview?.download.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => load().catch(() => undefined), POLL_MS)
    return () => clearInterval(timer)
  }, [running])

  const start = async () => {
    setError(null)
    try {
      const next = await apiRequest<ModelsOverview>('/api/environment/models/download', { method: 'POST' })
      if (alive.current) setOverview(next)
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  const missing = overview?.models.some((model) => model.files.some((file) => !file.present)) ?? false
  const download = overview?.download

  return (
    <div className="settings-section" data-testid="settings-models">
      <div className="between">
        <h2>模型</h2>
        <button type="button" className="button" data-testid="models-download" disabled={running || !missing} onClick={() => void start()}>
          {running ? '下载中…' : '现在全部下载'}
        </button>
      </div>
      <p className="muted">模型不随安装包走，第一次用到时自动下载并留着。想提前下好，点右上角的按钮。</p>

      {error ? (
        <div className="notice notice-error" data-testid="models-error">
          {error}
        </div>
      ) : null}
      {!overview && !error ? <p className="muted">读取中…</p> : null}

      {overview ? (
        <div className="box">
          {overview.models.length === 0 ? <div className="lrow muted">计算容器没有报告模型（可能没连上）</div> : null}
          {overview.models.map((model) => (
            <div className="lrow" key={model.ref} data-testid={`model-${model.ref}`}>
              <div className="grow">
                {model.title}
                <div className="muted small mono">{model.ref}</div>
              </div>
              <span className="muted">{sizeText(model.files.reduce((sum, file) => sum + file.size, 0))}</span>
              <span className={`status ${model.files.every((file) => file.present) ? 'status-ok' : 'status-warn'}`} data-testid={`model-status-${model.ref}`}>
                {modelLabel(model)}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {download && download.status !== 'idle' ? (
        <div className={`notice ${download.status === 'failed' ? 'notice-error' : 'notice-ok'}`} data-testid="models-log">
          {download.status === 'done'
            ? '全部下载完成'
            : download.status === 'failed'
              ? `下载失败：${download.error}`
              : `正在下载 ${Math.round(download.progress * 100)}%`}
          {download.status === 'running' ? (
            <div className="progress" data-testid="models-download-progress">
              <div className="progress-bar" style={{ width: `${Math.round(download.progress * 100)}%` }} />
            </div>
          ) : null}
          <pre className="small mono">{download.lines.slice(-8).join('\n')}</pre>
        </div>
      ) : null}
    </div>
  )
}
