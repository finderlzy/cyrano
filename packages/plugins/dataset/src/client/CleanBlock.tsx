// 清洗校对这一步：上面一排四个步骤块（去背景音、去混响、切片、语音识别），下面按切片校对。
// 每块只有名字、状态和一个按钮：做这一步（从这一步一直做到识别）、重试这一步（失败或取消后继续），
// 失败步骤的下一个块可以跳过失败步骤接着做；声明了自带切片的块可以撤回。
// 点语音识别而素材还没在 cyrano 里切片时，先弹提醒，让用户选自带、直接识别还是去切片。
// 出错写在这一步里，原因、重试和看日志由任务进度组件给出；清洗完成后把位置留给切片表。
import { useEffect, useRef, useState } from 'react'
import { isTaskActive, type Material, type PreprocessStep, type Task } from '@cyrano/shared'
import {
  ComputeHintView,
  TaskProgress,
  apiGet,
  apiPatch,
  apiRequest,
  retryTask,
  taskStore,
  useComputeHint,
  useTask,
  type StepBlockProps,
} from '@cyrano/client-util'
import { ImportCleanedButton } from './ImportCleaned'
import { SliceReminder } from './SliceReminder'
import { Slices } from './Slices'
import { StepRow } from './StepRow'
import { UseDirectButton } from './UseDirect'
import { useDataset } from './useDataset'
import { canUseDirectly, cleanReport, messageOf, reminderOrder, stepActions, type SliceReminderChoice, type StepAction } from './view'

export function CleanBlock({ character, revision, changed, expanded, report }: StepBlockProps) {
  const compute = useComputeHint()
  const { dataset, error: loadError } = useDataset(character.id, revision)
  const task = useTask(dataset?.taskId ?? null)
  const [steps, setSteps] = useState<PreprocessStep[]>([])
  const [error, setError] = useState<string | null>(null)
  const [reminder, setReminder] = useState<{ action: StepAction; order: SliceReminderChoice[] } | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    apiGet<PreprocessStep[]>('/api/preprocess/steps')
      .then((list) => {
        if (alive.current) setSteps(list)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [revision])

  // 清洗任务结束（成功、失败或取消）时让大家重读一次，拿到新的数据集状态；
  // 重试后任务又排上了，数据集回到清洗中，同样重读。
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
    dataset?.presliced,
    task?.status,
  ])

  const postPreprocess = async (skip: string[]) => {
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

  const retryStep = async () => {
    if (!task) return
    setError(null)
    try {
      await retryTask(task.id)
      changed()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  const undoPresliced = async () => {
    if (!dataset) return
    setError(null)
    try {
      await apiPatch(`/api/datasets/${dataset.id}`, { presliced: false })
      changed()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  const runAction = async (action: StepAction) => {
    if (!dataset) return
    if (action.kind === 'retry') return retryStep()
    if (action.kind === 'undo') return undoPresliced()
    if (action.kind === 'skip') {
      if (action.step) await skipStep(action.step)
      return
    }
    const skip = action.skip ?? []
    // 还没在 cyrano 里切片又要跳过切片：先取素材时长决定提醒选项的顺序。
    if (skip.includes('slice') && !dataset.presliced) {
      setError(null)
      try {
        const materials = await apiGet<Material[]>(`/api/datasets/${dataset.id}/materials`)
        if (alive.current) setReminder({ action, order: reminderOrder(materials) })
      } catch (reason) {
        if (alive.current) setError(messageOf(reason))
      }
      return
    }
    await postPreprocess(skip)
  }

  const pickReminder = async (choice: SliceReminderChoice) => {
    if (!dataset || !reminder) return
    const { action } = reminder
    setReminder(null)
    if (choice === 'slice') {
      const index = steps.findIndex((step) => step.id === 'slice')
      if (index < 0) return
      await postPreprocess(steps.slice(0, index).map((step) => step.id))
      return
    }
    if (choice === 'declared') {
      setError(null)
      try {
        await apiPatch(`/api/datasets/${dataset.id}`, { presliced: true })
        changed()
      } catch (reason) {
        if (alive.current) setError(messageOf(reason))
        return
      }
    }
    await postPreprocess(action.skip ?? [])
  }

  if (!dataset || !current) return loadError ? <div className="notice notice-error">{loadError}</div> : null

  const busy = dataset.status === 'preprocessing'
  const canStart = !busy && dataset.pendingMaterialCount > 0
  const showTask = task && (busy || task.status !== 'succeeded')
  const shownError = error ?? loadError
  const blocks = stepActions(steps, dataset, task)
  const items = blocks.map((block) => ({
    step: steps.find((step) => step.id === block.id)!,
    state: block.state,
    action: block.action ? { ...block.action, disabled: block.action.kind === 'run' && compute.blocked } : null,
  }))
  const hasStepPrimary = items.some((item) => item.action?.primary)

  return (
    <div className="stack clean-block" data-testid="clean-block">
      {current.state === 'blocked' ? <p className="muted small">{current.hint}。</p> : null}

      {steps.length ? (
        <StepRow items={items} onAction={(action) => void runAction(action)} />
      ) : (
        <p className="muted small">没有可用的清洗步骤，请先启用清洗步骤插件。</p>
      )}
      {canStart ? <ComputeHintView hint={compute.hint} /> : null}

      {showTask && task ? <TaskProgress task={task} title="清洗" steps={false} actions={busy} /> : null}
      {shownError ? (
        <div className="notice notice-error" data-testid="preprocess-error">
          {shownError}
        </div>
      ) : null}

      <div className="row-wrap clean-links" data-testid="clean-extra-actions">
        <ImportCleanedButton dataset={dataset} disabled={busy} onChanged={changed} testid="import-cleaned" link />
        {canUseDirectly(dataset) ? (
          <span data-testid="use-direct-entry">
            <UseDirectButton dataset={dataset} onChanged={changed} link />
          </span>
        ) : null}
      </div>

      {expanded && dataset.sliceCount > 0 ? (
        <Slices dataset={dataset} busy={busy} onChange={changed} primary={!hasStepPrimary} />
      ) : null}

      {reminder ? (
        <SliceReminder order={reminder.order} onPick={(choice) => void pickReminder(choice)} onCancel={() => setReminder(null)} />
      ) : null}
    </div>
  )
}
