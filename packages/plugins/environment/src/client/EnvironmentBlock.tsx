// 设置页里的“计算环境”块：计算端地址和连接状态，清洗、GSV、RVC 三份环境的就绪情况，GSV 推理服务状态，以及“重新检测”。
// 只显示计算端报告的情况，不安装。
// 没就绪时每几秒读一次状态，计算容器起来后自己变成就绪；就绪了就不轮询，离开页面也停。
import { useEffect, useRef, useState } from 'react'
import type { EnvironmentStatus } from '@cyrano/shared'
import { ApiError, apiGet, apiRequest } from '@cyrano/client-util'
import { AddressForm } from './AddressForm'
import { availabilityText, connectionLabel, gpuNotice, stateLabel } from './view'

const POLL_MS = 3000

function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

const environments = [
  ['cleaning', '清洗环境', '去背景音、去混响、切片、识别'],
  ['gsv', 'GSV 环境', 'GSV 训练与合成'],
  ['rvc', 'RVC 环境', 'RVC 训练与变声'],
] as const

// 显卡不能用时一直显示，没有忽略按钮：不影响继续用，只是用 CPU 跑。
function GpuNotice({ gpu }: { gpu: EnvironmentStatus['gpu'] }) {
  const notice = gpuNotice(gpu)
  if (!notice) return null
  return (
    <div className="notice notice-warn" data-testid="env-gpu-notice" data-state={gpu?.state}>
      <div data-testid="env-gpu-summary">{notice.summary}</div>
      {notice.lines.map((line) => (
        <div key={line.text} className="small">
          {line.text}
          {line.code ? (
            <div>
              <code className="mono">{line.code}</code>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function EnvironmentBlock() {
  const [status, setStatus] = useState<EnvironmentStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 页面是否还在。请求回来时页面可能已经被卸掉。
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = async () => {
    const next = await apiGet<EnvironmentStatus>('/api/environment')
    if (alive.current) setStatus(next)
  }

  useEffect(() => {
    load().catch((reason) => alive.current && setError(messageOf(reason)))
  }, [])

  // 显卡还在检查时也要继续读，检查完提示才会更新。
  const waiting = status !== null && (status.status !== 'ready' || status.gpu?.state === 'checking')
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => load().catch(() => undefined), POLL_MS)
    return () => clearInterval(timer)
  }, [waiting])

  const recheck = async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await apiRequest<EnvironmentStatus>('/api/environment/check', { method: 'POST' })
      if (alive.current) setStatus(next)
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const connection = status?.steps.find((step) => step.id === 'compute')

  return (
    <div className="settings-section" data-testid="settings-environment">
      <div className="between">
        <h2>计算环境</h2>
        {status ? (
          <span className={`status ${status.status === 'ready' ? 'status-ok' : 'status-warn'}`} data-testid="env-status">
            {stateLabel(status.status)}
          </span>
        ) : null}
      </div>
      <p className="muted">清洗、训练、合成都在计算端运行。这里只显示就绪情况，不提供安装。</p>

      {error ? (
        <div className="notice notice-error" data-testid="env-error">
          {error}
        </div>
      ) : null}
      {!status && !error ? <p className="muted">读取中…</p> : null}

      {status ? (
        <>
          {status.status === 'ready' ? (
            <div className="notice notice-ok" data-testid="env-ready-notice">
              计算容器已连接，各项计算功能是否可用请看下方各环境的状态。
            </div>
          ) : null}

          {gpuNotice(status.gpu) ? <GpuNotice gpu={status.gpu} /> : null}

          <div className="box">
            <div className="lrow" data-testid="env-step-compute" data-status={connection?.status ?? 'pending'}>
              <div className="grow">
                计算端地址
                <div className="muted small">Cyrano 通过这个地址连接做计算的计算端</div>
              </div>
              <span className="mono" data-testid="env-url">
                {status.computeUrl ?? '计算端插件没有开着'}
              </span>
              {connection ? (
                <span
                  className={
                    connection.status === 'done'
                      ? 'status status-ok'
                      : connection.status === 'failed'
                        ? 'status status-danger'
                        : connection.status === 'running'
                          ? 'status status-warn'
                          : 'status'
                  }
                  data-testid="env-step-compute-status"
                >
                  {connectionLabel(connection.status)}
                </span>
              ) : null}
              <button type="button" className="button" data-testid="env-check" disabled={busy} onClick={() => void recheck()}>
                重新检测
              </button>
            </div>
            <AddressForm onSaved={() => void load().catch(() => undefined)} />
            {connection?.error ? (
              <div className="notice notice-error lrow-note" data-testid="env-step-compute-error">
                {connection.error.message}
                <span className="muted mono"> {connection.error.code}</span>
              </div>
            ) : null}

            {environments.map(([name, title, hint]) => {
              const environment = status.environments[name]
              return (
                <div className="lrow" key={name} data-testid={`env-ready-${name}`} data-available={environment.available}>
                  <div className="grow">
                    {title}
                    <div className="muted small">{hint}</div>
                  </div>
                  <span className={environment.available ? 'status status-ok' : 'status status-danger'}>
                    {availabilityText(environment)}
                  </span>
                </div>
              )
            })}

            <div className="lrow">
              <div className="grow">
                GSV 推理服务
                <div className="muted small">按需启动，空闲一段时间后自动停</div>
              </div>
              <span data-testid="env-gsv">
                {status.gsv.status === 'stopped'
                  ? '未启动'
                  : status.gsv.status === 'starting'
                    ? '启动中'
                    : `运行中，已加载 ${status.gsv.model ?? '无'}`}
              </span>
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}
