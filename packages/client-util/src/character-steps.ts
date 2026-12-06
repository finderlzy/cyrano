// 角色页四步的状态规则，不碰界面，所以能单独测。
// 每个插件放进来的块各自报告自己的状态，这里把同一步里的几个块合成这一步的状态，
// 并定出当前是哪一步、默认展开哪些。
import type { ReactNode } from 'react'

export type CharacterStepId = 'material' | 'clean' | 'model' | 'reference'

/** 一步的四种状态：已完成、进行中、出错、还不能做。 */
export type StepState = 'done' | 'active' | 'error' | 'blocked'

const stateLabels: Record<StepState, string> = {
  done: '已完成',
  active: '进行中',
  error: '出错',
  blocked: '还不能做',
}

export function stepStateLabel(state: StepState): string {
  return stateLabels[state]
}

/** 一个块对自己那部分的报告。 */
export interface BlockReport {
  state: StepState
  /** 正在有任务在跑（例如训练中）。有它就不会因为别的块已完成而把这一步当成做完。 */
  busy?: boolean
  /** 收起时显示在标题后面的一行摘要。 */
  summary?: ReactNode
  /** 还不能做时写明前提。 */
  hint?: string
  /** 还不能做时仍可以展开（例如还没清洗完，也能先导入已有的模型）。 */
  openable?: boolean
  /** 这一步还没完全做完，但后面的步骤已经可以开始了（例如切片已清洗出来、还没校对：变声此时就能训练）。 */
  ready?: boolean
}

export interface StepView {
  state: StepState
  busy: boolean
  summary: ReactNode[]
  hint?: string
  openable: boolean
  ready: boolean
}

interface StepDefinition {
  id: CharacterStepId
  title: string
  /** 这些步骤没做完（也没就绪）时，这一步先不能做（只对已有的步骤算，插件关了的步骤不用等）。 */
  after?: CharacterStepId[]
  afterHint?: string
  /** 这一步里的任务跑完时，用户正展开着，就保持展开，不跟着“只展开当前一步”收起。 */
  keepOpenWhenFinished?: boolean
}

export const characterStepDefinitions: readonly StepDefinition[] = [
  { id: 'material', title: '素材' },
  { id: 'clean', title: '清洗校对' },
  {
    id: 'model',
    title: '模型',
    after: ['clean'],
    afterHint: '清洗出切片后可训练（TTS 还要校对完成），也可以先导入已有的模型',
    keepOpenWhenFinished: true,
  },
  { id: 'reference', title: '参考音频' },
]

/** 同一步里几个块的报告合成一份：出错优先，其次在跑，其次已完成，其次可以做，都不能做才是还不能做。 */
export function mergeReports(reports: BlockReport[]): StepView | null {
  if (!reports.length) return null
  const busy = reports.some((report) => report.busy)
  let state: StepState
  if (reports.some((report) => report.state === 'error')) state = 'error'
  else if (busy) state = 'active'
  else if (reports.some((report) => report.state === 'done')) state = 'done'
  else if (reports.some((report) => report.state === 'active')) state = 'active'
  else state = 'blocked'
  return {
    state,
    busy,
    summary: reports.map((report) => report.summary).filter((item) => item !== undefined && item !== null && item !== ''),
    hint: reports.find((report) => report.state === 'blocked' && report.hint)?.hint,
    openable: reports.some((report) => report.openable),
    ready: state === 'done' || reports.some((report) => report.ready),
  }
}

export interface ResolvedStep extends StepView {
  id: CharacterStepId
  title: string
}

/** 按固定顺序排好各步的状态；没有块的步骤不出现；前面的步骤没做完的，这一步先灰着。 */
export function resolveSteps(reports: Partial<Record<CharacterStepId, BlockReport[]>>): ResolvedStep[] {
  const merged = new Map<CharacterStepId, StepView>()
  for (const definition of characterStepDefinitions) {
    const view = mergeReports(reports[definition.id] ?? [])
    if (view) merged.set(definition.id, view)
  }
  const steps: ResolvedStep[] = []
  for (const definition of characterStepDefinitions) {
    const view = merged.get(definition.id)
    if (!view) continue
    const waiting =
      view.state === 'active' &&
      !view.busy &&
      definition.after?.some((id) => {
        const earlier = merged.get(id)
        return earlier !== undefined && earlier.state !== 'done' && !earlier.ready
      })
    steps.push({
      id: definition.id,
      title: definition.title,
      ...(waiting ? { ...view, state: 'blocked' as const, hint: definition.afterHint, openable: true } : view),
    })
  }
  return steps
}

/** 当前这一步：第一个进行中或出错的。全做完了、或剩下的都还不能做，就没有。 */
export function currentStepId(steps: ResolvedStep[]): CharacterStepId | null {
  return steps.find((step) => step.state === 'active' || step.state === 'error')?.id ?? null
}

/** 展开哪些步骤：默认只展开当前一步；用户点开或收起过的按用户的。还不能做又不许展开的，不展开。 */
export function expandedSteps(steps: ResolvedStep[], overrides: Partial<Record<CharacterStepId, boolean>>): CharacterStepId[] {
  const current = currentStepId(steps)
  return steps
    .filter((step) => {
      if (step.state === 'blocked' && !step.openable) return false
      return overrides[step.id] ?? step.id === current
    })
    .map((step) => step.id)
}

const keepOpenIds = characterStepDefinitions.filter((definition) => definition.keepOpenWhenFinished).map((definition) => definition.id)

/** 记下哪些步骤是“用户展开着、而且里面有任务在跑”的，它们做完时要保持展开；用户收起了就不再记。 */
export function watchBusySteps(
  steps: ResolvedStep[],
  open: CharacterStepId[],
  watched: CharacterStepId[],
): CharacterStepId[] {
  const next = new Set(watched.filter((id) => open.includes(id)))
  for (const step of steps) {
    if (keepOpenIds.includes(step.id) && step.busy && open.includes(step.id)) next.add(step.id)
  }
  return [...next]
}

/** 当前一步变了的时候，哪些步骤要保持展开：记着的、现在已完成、用户仍展开着。 */
export function keepOpenAfterFinish(
  steps: ResolvedStep[],
  open: CharacterStepId[],
  watched: CharacterStepId[],
): CharacterStepId[] {
  return steps
    .filter((step) => keepOpenIds.includes(step.id) && watched.includes(step.id) && open.includes(step.id) && step.state === 'done')
    .map((step) => step.id)
}
