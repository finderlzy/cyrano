// 清洗校对这一步：上面是清洗流水线各步（去背景音、去混响、切片、识别）的状态，下面按切片校对。
// 出错写在这一步里，说清是哪个文件、哪一步出了什么错，给出“从这一步继续”“跳过这一步”（只对可跳过的）“看日志”；
// 继续就是重试这个任务：已完成的步骤和已处理完的素材不重跑。
// 出错的显示、继续和看日志是任务进度组件自带的，这里只改按钮上的字、加上“跳过这一步”。
import { useEffect, useRef, useState } from 'react'
import { isTaskActive, type PreprocessStep } from '@cyrano/shared'
import type { Task } from '@cyrano/shared'
import { ComputeHintView, TaskProgress, apiGet, apiRequest, taskStore, useComputeHint, useTask, type StepBlockProps } from '@cyrano/client-util'
import { ImportCleanedButton } from './ImportCleaned'
import { Slices } from './Slices'
import { UseDirectButton } from './UseDirect'
import { useDataset } from './useDataset'
import { canSkipStep, canUseDirectly, cleanReport, messageOf, resumeStep, stepCardLabels, stepCardStates } from './view'

export function CleanBlock({ character, revision, changed, expanded, report }: StepBlockProps) {
  const compute = useComputeHint()
  const { dataset, error: loadError } = useDataset(character.id, revision)
  const task = useTask(dataset?.taskId ?? null)
  const [steps, setSteps] = useState<PreprocessStep[]>([])
  const [skip, setSkip] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    apiGet<PreprocessStep[]>('/api/preprocess/steps')
      .then((list) => alive.current && setSteps(list))
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [revision])

  // 清洗任务结束（成功、失败或取消）时让大家重读一次，拿到新的数据集状态；
  // 在任务卡片上点了重试：任务又排上了，数据集回到清洗中，同样重读。
  const wasActive = useRef(false)
  useEffect(() => {
    const status = task?.status
    if (!status || !dataset) return
    if (isTaskActive(status)) {
      wasActive.current = true
      if (dataset.status !== 'preprocessing') changed()
      return
    }
    if (wasActive.current || dataset.status === 'preprocessing') {
      wasActive.current = false
      changed()
    }
  }, [task?.status])

  const current = dataset ? cleanReport(dataset, task) : null
  useEffect(() => {
    if (current) report(current)
  }, [
    dataset?.status,
    dataset?.materialCount,
    dataset?.pendingMaterialCount,
    dataset?.sliceCount,
    dataset?.keptSliceCount,
    dataset?.unreviewedCount,
    task?.status,
  ])

  const start = async () => {
    if (!dataset) return
    setError(null)
    try {
      await apiRequest(`/api/datasets/${dataset.id}/preprocess`, { method: 'POST', body: JSON.stringify({ skip }) })
      changed()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  // 跳过出错的这一步：任务去掉它再接着做；换上最新的任务，页面随即开始跟进度。
  const skipStep = async (stepId: string) => {
    if (!dataset) return
    setError(null)
    try {
      await apiRequest(`/api/datasets/${dataset.id}/preprocess/skip`, { method: 'POST', body: JSON.stringify({ step: stepId }) })
      if (dataset.taskId !== null) taskStore.set(await apiGet<Task>(`/api/tasks/${dataset.taskId}`))
      changed()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  if (!dataset || !current) return loadError ? <div className="notice notice-error">{loadError}</div> : null

  const busy = dataset.status === 'preprocessing'
  const cards = stepCardStates(steps, dataset, task)
  const showTask = task && (busy || task.status !== 'succeeded')
  const shownError = error ?? loadError
  const resume = resumeStep(task)
  const resumeLabel = resume ? `从${resume.name}继续` : undefined

  return (
    <div className="stack" data-testid="clean-block">
      {current.state === 'blocked' ? <p className="muted small">{current.hint}。</p> : null}

      <div className="clean-cards" data-testid="preprocess-steps">
        {steps.map((step) => {
          const card = cards.find((item) => item.id === step.id)!
          const canSkip = step.skippable && dataset.pendingMaterialCount > 0 && !busy
          return (
            <div key={step.id} className={`clean-card clean-card-${card.state}`} data-testid={`step-${step.id}`} data-state={card.state}>
              <div className="clean-card-name">{step.title}</div>
              <span className="muted small" data-testid={`step-state-${step.id}`}>
                {stepCardLabels[card.state]}
              </span>
              {canSkip ? (
                <label className="small">
                  <input
                    type="checkbox"
                    data-testid={`step-skip-${step.id}`}
                    checked={skip.includes(step.id)}
                    onChange={(event) =>
                      setSkip((old) => (event.target.checked ? [...old, step.id] : old.filter((id) => id !== step.id)))
                    }
                  />{' '}
                  跳过
                </label>
              ) : null}
            </div>
          )
        })}
        {steps.length === 0 ? <p className="muted small">没有可用的清洗步骤，请先启用清洗步骤插件。</p> : null}
      </div>

      {showTask ? (
        <TaskProgress
          task={task}
          title="清洗"
          steps={false}
          retryLabel={resumeLabel}
          extraActions={
            resume && canSkipStep(task, steps, resume.id) ? (
              <button
                type="button"
                className="button"
                data-testid="preprocess-skip-step"
                onClick={() => void skipStep(resume.id)}
              >
                跳过{resume.name}
              </button>
            ) : null
          }
        />
      ) : null}
      {shownError ? (
        <div className="notice notice-error" data-testid="preprocess-error">
          {shownError}
        </div>
      ) : null}

      <div className="row-wrap" data-testid="clean-actions">
        {!busy && dataset.pendingMaterialCount > 0 ? (
          <button
            type="button"
            className="button button-primary"
            data-testid="preprocess-start"
            disabled={!steps.length || compute.blocked}
            onClick={() => void start()}
          >
            {task?.status === 'failed' ? '重新清洗' : '开始清洗'}
          </button>
        ) : null}
        {!busy && dataset.pendingMaterialCount > 0 ? <ComputeHintView hint={compute.hint} /> : null}
        <span className="muted small" data-testid="clean-summary">
          只清洗还没清洗过的素材，已有的切片不动。
        </span>
      </div>

      <div className="row-wrap muted small" data-testid="clean-extra-actions">
        <span>已经有清洗好的音频？</span>
        <ImportCleanedButton dataset={dataset} disabled={busy} onChanged={changed} testid="import-cleaned" />
      </div>

      {canUseDirectly(dataset) ? (
        <div className="row-wrap muted small" data-testid="use-direct-entry">
          <span>素材本来就是切好的干净短音频？</span>
          <UseDirectButton dataset={dataset} onChanged={changed} />
        </div>
      ) : null}

      {expanded && dataset.sliceCount > 0 ? <Slices dataset={dataset} onChange={changed} /> : null}

      {dataset.sliceCount > 0 ? (
        <ReviewComplete dataset={dataset} busy={busy} onChange={changed} />
      ) : null}
    </div>
  )
}

function ReviewComplete({ dataset, busy, onChange }: { dataset: { id: number; unreviewedCount: number }; busy: boolean; onChange(): void }) {
  const [error, setError] = useState<string | null>(null)
  const complete = async () => {
    setError(null)
    try {
      await apiRequest(`/api/datasets/${dataset.id}/review/complete`, { method: 'POST' })
      onChange()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }
  return (
    <div className="stack">
      {error ? (
        <div className="notice notice-error" data-testid="review-error">
          {error}
        </div>
      ) : null}
      <div className="actions">
        <button
          type="button"
          className="button button-primary"
          data-testid="review-complete"
          disabled={busy || dataset.unreviewedCount === 0}
          onClick={() => void complete()}
        >
          确认校对完成
        </button>
      </div>
    </div>
  )
}
