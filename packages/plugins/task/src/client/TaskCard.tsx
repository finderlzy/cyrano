// 就地显示一个任务的整套组件：标题和状态、整体进度、各步骤、出错原因，以及取消、重试、看日志。
// 角色页、配音页、顶栏浮层都用它，任务进度在哪里都长一个样。
// 剩余时间按已用时间和完成比例估算；出错时先说发生了什么、再说怎么办，原文放在“看日志”里；
// 日志在任务运行时实时滚动，用户往上翻了就不再自动跳到底。
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Task, TaskLog } from '@cyrano/shared'
import { isTaskActive } from '@cyrano/shared'
import {
  ApiError,
  apiGet,
  cancelTask,
  explainTaskError,
  formatRemaining,
  progressPercent,
  retryTask,
  shouldFollowLog,
  taskOverallPercent,
  taskRemainingSeconds,
  taskPositionLabel,
  taskStatusLabel,
  taskTitle,
  type TaskProgressProps,
} from '@cyrano/client-util'

const statusClass: Record<Task['status'], string> = {
  queued: 'status',
  running: 'status status-warn',
  succeeded: 'status status-ok',
  failed: 'status status-danger',
  cancelled: 'status',
}

const stepLabels = { pending: '未开始', running: '进行中', done: '已完成', failed: '失败' } as const

export function TaskCard({
  task,
  title,
  actions = true,
  logs = true,
  steps = true,
  subtitle,
  remaining,
  retryLabel,
  extraActions,
}: TaskProgressProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showLog, setShowLog] = useState(false)
  const position = taskPositionLabel(task)
  const active = isTaskActive(task.status)
  const retryable = task.status === 'failed' || task.status === 'cancelled'
  const percent = taskOverallPercent(task)
  const explained = explainTaskError(task)
  const remainingSeconds = taskRemainingSeconds(task, Date.now())

  const act = async (action: (id: number) => Promise<Task>) => {
    setBusy(true)
    setError(null)
    try {
      await action(task.id)
    } catch (reason) {
      setError(reason instanceof ApiError || reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="task" data-testid={`task-${task.id}`}>
      <div className="between">
        <div className="row-wrap">
          <strong>{title ?? taskTitle(task.type)}</strong>
          <span className={statusClass[task.status]} data-testid={`task-status-${task.id}`}>
            {taskStatusLabel(task.status)}
          </span>
          {position ? (
            <span className="muted small" data-testid={`task-position-${task.id}`}>
              {position}
            </span>
          ) : null}
        </div>
        <div className="row-wrap">
          {percent !== null && active ? (
            <span className="muted small" data-testid={`task-percent-${task.id}`}>
              {percent}%
            </span>
          ) : null}
          {remaining ?? (remainingSeconds !== null ? (
            <span className="muted small" data-testid={`task-remaining-${task.id}`}>
              {formatRemaining(remainingSeconds)}
            </span>
          ) : null)}
        </div>
      </div>
      {subtitle ? <div className="muted small task-subtitle">{subtitle}</div> : null}

      {task.status === 'running' ? (
        <div className="progress-wrap">
          <div className="progress">
            <div className="progress-bar" style={{ width: `${percent ?? 0}%` }} />
          </div>
        </div>
      ) : null}

      <ol className="steps" hidden={!steps}>
        {task.steps.map((step) => {
          const stepPercent = progressPercent(step.progress)
          return (
            <li key={step.id} className="step" data-testid={`task-step-${task.id}-${step.id}`} data-status={step.status}>
              <div className="between">
                <span>{step.name}</span>
                <span className="muted small">
                  {stepLabels[step.status]}
                  {stepPercent !== null && step.status === 'running' ? ` ${stepPercent}%` : ''}
                  {step.total !== null && step.completed !== null && step.status === 'running' ? `（${step.completed}/${step.total}）` : ''}
                </span>
              </div>
            </li>
          )
        })}
      </ol>

      {explained ? (
        <div className="notice notice-error" data-testid={`task-error-${task.id}`}>
          <div>{explained.what}</div>
          <div className="small" data-testid={`task-error-next-${task.id}`}>
            {explained.next}
          </div>
        </div>
      ) : null}
      {error ? (
        <div className="notice notice-error" data-testid={`task-action-error-${task.id}`}>
          {error}
        </div>
      ) : null}

      {actions || logs ? (
        <div className="row-wrap">
          {actions && active ? (
            <button
              type="button"
              className="button button-quiet"
              disabled={busy}
              data-testid={`task-cancel-${task.id}`}
              onClick={() => void act(cancelTask)}
            >
              取消
            </button>
          ) : null}
          {actions && retryable ? (
            <button
              type="button"
              className="button"
              disabled={busy}
              data-testid={`task-retry-${task.id}`}
              onClick={() => void act(retryTask)}
            >
              {retryLabel ?? '重试'}
            </button>
          ) : null}
          {actions && retryable ? extraActions : null}
          {logs ? (
            <button
              type="button"
              className="button button-quiet"
              data-testid={`task-log-toggle-${task.id}`}
              onClick={() => setShowLog((value) => !value)}
            >
              {showLog ? '收起日志' : '看日志'}
            </button>
          ) : null}
        </div>
      ) : null}
      {logs && showLog ? <TaskLogView id={task.id} live={active} /> : null}
    </div>
  )
}

// 运行日志。点开时读一次；任务还在跑就每隔一两秒再读，跟着滚动。
// 停在底部时新内容出来就滚到底；用户往上翻了就留在原处，不自动跳。
function TaskLogView({ id, live }: { id: number; live: boolean }) {
  const [lines, setLines] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLPreElement>(null)
  const follow = useRef(true)

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const log = await apiGet<TaskLog>(`/api/tasks/${id}/log`)
        if (!alive) return
        setLines(log.lines)
        setError(null)
      } catch (reason) {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      }
    }
    void load()
    if (!live) return () => void (alive = false)
    const timer = setInterval(() => void load(), 1500)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [id, live])

  useLayoutEffect(() => {
    const element = box.current
    if (element && follow.current) element.scrollTop = element.scrollHeight
  }, [lines])

  return (
    <>
      {error ? <div className="notice notice-error">{error}</div> : null}
      {lines ? (
        <pre
          ref={box}
          className="log"
          data-testid={`task-log-${id}`}
          onScroll={(event) => {
            follow.current = shouldFollowLog(event.currentTarget)
          }}
        >
          {lines.length ? lines.join('\n') : '（没有日志）'}
        </pre>
      ) : null}
    </>
  )
}
