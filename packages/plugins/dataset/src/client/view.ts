// 角色页上素材和清洗校对两步的显示规则，与界面分开，方便单独测试。
import { isTaskActive, type Dataset, type PreprocessStep, type SliceHint, type Task, type TaskStep } from '@cyrano/shared'
import { ApiError, type BlockReport } from '@cyrano/client-util'

/** 取出能直接给用户看的错误文字。 */
export function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

export const hintLabels: Record<SliceHint, string> = {
  too_short: '过短',
  too_long: '过长',
  text_empty: '文本为空',
  speech_rate: '字数与时长对不上',
  too_quiet: '音量太小',
  clipping: '爆音',
}

/** 时长的说法：不到一分钟写秒，不到一小时写分钟，其余写小时和分钟。 */
export function formatDuration(seconds: number): string {
  const total = Math.round(seconds)
  if (total < 60) return `${total} 秒`
  const minutes = Math.round(total / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`
}

/** 素材这一步：没有素材就是当前该做的；有了就已完成，摘要写几段共多长。 */
export function materialReport(count: number, totalSeconds: number): BlockReport {
  if (count === 0) return { state: 'active', summary: undefined }
  return { state: 'done', summary: `${count} 段，共 ${formatDuration(totalSeconds)}` }
}

/**
 * 清洗校对这一步的状态和摘要。task 是数据集最近一次清洗的任务。
 * 切片已经清洗出来（没剔除的有、没在清洗）就标“就绪”：变声不要求校对，模型这一步可以开始。
 */
export function cleanReport(dataset: Dataset, task: Task | undefined): BlockReport {
  if (dataset.materialCount === 0) return { state: 'blocked', hint: '先上传素材' }
  if (dataset.status === 'preprocessing' || (task && isTaskActive(task.status))) {
    return { state: 'active', busy: true, summary: '清洗中' }
  }
  const ready = dataset.keptSliceCount > 0
  // 最近一次清洗失败了就是出错：导入的音频识别失败时没有“等着清洗的素材”，也要看得见。
  if (task?.status === 'failed') return { state: 'error', summary: '清洗出错', ready }
  if (dataset.pendingMaterialCount > 0) {
    if (task?.status === 'cancelled') {
      return { state: 'active', summary: `清洗已取消，还有 ${dataset.pendingMaterialCount} 份素材没清洗`, ready }
    }
    return { state: 'active', summary: `${dataset.pendingMaterialCount} 份素材还没清洗`, ready }
  }
  if (dataset.keptSliceCount === 0) {
    return { state: 'active', summary: dataset.sliceCount > 0 ? '没有可用的切片' : undefined }
  }
  if (dataset.unreviewedCount > 0) {
    return { state: 'active', summary: `${dataset.keptSliceCount} 条切片，${dataset.unreviewedCount} 条没校对`, ready }
  }
  return {
    state: 'done',
    summary: `清洗完成：${dataset.sliceCount} 条切片，已校对 ${dataset.keptSliceCount - dataset.unreviewedCount} 条`,
  }
}

/** 出错或取消后“从这一步继续”的那一步：失败的那步，取消的是没做完的第一步；任务不是这两种状态就没有。 */
export function resumeStep(task: Task | undefined): TaskStep | null {
  if (!task || (task.status !== 'failed' && task.status !== 'cancelled')) return null
  return task.steps.find((step) => step.status === 'failed') ?? task.steps.find((step) => step.status !== 'done') ?? null
}

/** 能不能给这一步“跳过”：步骤本身可跳过，且不是任务里最后一步（跳过要有后面的步骤接着收尾）。 */
export function canSkipStep(task: Task, steps: PreprocessStep[], stepId: string): boolean {
  const step = steps.find((item) => item.id === stepId)
  return !!step?.skippable && task.steps.at(-1)?.id !== stepId
}

/**
 * 语音识别前的提醒按什么顺序排三个选项：
 * 素材全部在 15 秒以内就把“我的素材已经切好了”放第一，有更长的音频就把“去切片”放第一。
 */
export type SliceReminderChoice = 'declared' | 'direct' | 'slice'

export function reminderOrder(materials: Array<{ duration: number }>): SliceReminderChoice[] {
  const allShort = materials.every((material) => material.duration <= 15)
  return allShort ? ['declared', 'direct', 'slice'] : ['slice', 'declared', 'direct']
}

export type StepActionKind = 'run' | 'retry' | 'skip' | 'undo'

/** 步骤块上唯一的按钮：做这一步、重试、跳过失败的步骤，或撤回“自带切片”。 */
export interface StepAction {
  kind: StepActionKind
  label: string
  primary: boolean
  /** run：发起清洗时要跳过的前面步骤；skip：要跳过的失败步骤。 */
  skip?: string[]
  step?: string
}

export interface StepBlockView {
  id: string
  state: StepCardState
  action: StepAction | null
}

/**
 * 每个清洗步骤块现在显示的状态和那一个按钮。
 * 清洗失败或取消时，失败块给“重试这一步”，它的下一块（若失败步骤可跳过）给“跳过失败步骤”；
 * 其余有空闲素材可清洗时，每个还没做的块给“做这一步”（从这一步一直做到识别，跳过前面的步骤），
 * 第一个该做的块是主按钮；声明了自带切片的块给“撤回”。
 */
export function stepActions(steps: PreprocessStep[], dataset: Dataset, task: Task | undefined): StepBlockView[] {
  const busy = dataset.status === 'preprocessing' || (task !== undefined && isTaskActive(task.status))
  const cards = stepCardStates(steps, dataset, task)
  const blocks: StepBlockView[] = steps.map((step, index) => ({
    id: step.id,
    state: cards[index]!.state,
    action: null,
  }))
  const find = (id: string) => blocks.find((block) => block.id === id)

  // 声明已切好的块可以撤回：撤回就是设回 presliced = false。
  if (!busy) {
    for (const block of blocks) {
      if (block.state === 'declared') block.action = { kind: 'undo', label: '撤回', primary: false }
    }
  }
  if (busy) return blocks

  const retryable = task && !isTaskActive(task.status) && (task.status === 'failed' || task.status === 'cancelled')
  if (retryable) {
    const target = resumeStep(task)
    if (target) {
      const targetBlock = find(target.id)
      if (targetBlock && targetBlock.state !== 'declared') {
        targetBlock.action = { kind: 'retry', label: '重试这一步', primary: true }
      }
      const provider = steps.find((step) => step.id === target.id)
      const targetIndex = task.steps.findIndex((step) => step.id === target.id)
      const next = task.steps.slice(targetIndex + 1).find((step) => step.status !== 'done')
      const nextBlock = next ? find(next.id) : undefined
      if (targetBlock && targetBlock.state !== 'declared' && nextBlock && canSkipStep(task, steps, target.id) && provider) {
        nextBlock.action = { kind: 'skip', label: `跳过${provider.title}`, primary: false, step: target.id }
      }
    }
    return blocks
  }

  const canStart = dataset.pendingMaterialCount > 0
  if (canStart) {
    let primaryGiven = false
    for (const [index, block] of blocks.entries()) {
      if (block.action) continue
      if (block.state !== 'pending' && block.state !== 'skipped') continue
      const skip = steps.slice(0, index).map((step) => step.id)
      block.action = { kind: 'run', label: '做这一步', primary: false, skip }
    }
    for (const block of blocks) {
      if (block.action?.kind === 'run' && !primaryGiven) {
        block.action = { ...block.action, primary: true }
        primaryGiven = true
      }
    }
  }
  return blocks
}

/** “不清洗，直接用这些素材”：有还没清洗的素材、且这会儿没在清洗时才给。 */
export function canUseDirectly(dataset: Dataset): boolean {
  return dataset.status !== 'preprocessing' && dataset.pendingMaterialCount > 0
}

/** 导入清单里“类型”一栏：按扩展名写成音频格式。 */
export function importFileType(name: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(name)
  return match ? `${match[1]!.toUpperCase()} 音频` : '音频'
}

/** 角色列表里的小状态：出错写“清洗出错”，在跑写“清洗中”，其余没有。 */
export function cleanStatusPart(report: Pick<BlockReport, 'state' | 'busy'>): string | null {
  if (report.state === 'error') return '清洗出错'
  if (report.busy) return '清洗中'
  return null
}

export type StepCardState = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'declared'

export const stepCardLabels: Record<StepCardState, string> = {
  pending: '未开始',
  running: '进行中',
  done: '完成',
  failed: '失败',
  skipped: '已跳过',
  declared: '完成（自带）',
}

/**
 * 清洗流水线各步的状态：
 * 最近一次清洗还在跑、失败或取消了，按它里面各步的状态，里面没有的是跳过的；
 * 清洗成功且没有新素材，里面有的算完成；其余（没清洗过，或之后又传了新素材）都是未开始。
 */
export function stepCardStates(
  steps: PreprocessStep[],
  dataset: Dataset,
  task: Task | undefined,
): Array<{ id: string; state: StepCardState }> {
  const useTask = task && (task.status !== 'succeeded' || dataset.pendingMaterialCount === 0)
  return steps.map((step) => {
    // 用户声明素材已经切好：清洗时跳过切片，这块显示已完成但标“自带”，和 cyrano 自己切的区分开。
    if (step.id === 'slice' && dataset.presliced) return { id: step.id, state: 'declared' as const }
    if (!useTask) return { id: step.id, state: 'pending' as const }
    const inTask = task.steps.find((item) => item.id === step.id)
    if (!inTask) return { id: step.id, state: 'skipped' as const }
    return { id: step.id, state: inTask.status === 'done' ? 'done' : inTask.status }
  })
}
