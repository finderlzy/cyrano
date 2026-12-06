// 角色页右边的四步：素材 → 清洗校对 → 模型 → 参考音频。
// 每一步的内容由各插件放进对应位置的块提供；块收起时也挂着，只负责报告自己的状态和摘要，
// 这里把报告合成每步的状态，定出当前一步、默认只展开它，其余的收成一行摘要，点开能看能改。
import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react'
import {
  characterStepDefinitions,
  currentStepId,
  expandedSteps,
  keepOpenAfterFinish,
  resolveSteps,
  watchBusySteps,
  stepStateLabel,
  useSlotItems,
  type BlockReport,
  type CharacterSlots,
  type CharacterStepId,
  type StepBlockProps,
} from '@cyrano/client-util'
import type { Character } from '@cyrano/shared'

type Reports = Partial<Record<CharacterStepId, Record<string, BlockReport | null>>>

export function Steps({
  character,
  slots,
  revision,
  changed,
}: {
  character: Character
  slots: CharacterSlots
  revision: number
  changed(): void
}) {
  const items = {
    material: useSlotItems(slots, 'material'),
    clean: useSlotItems(slots, 'clean'),
    model: useSlotItems(slots, 'model'),
    reference: useSlotItems(slots, 'reference'),
  }
  const [reports, setReports] = useState<Reports>({})
  const [overrides, setOverrides] = useState<Partial<Record<CharacterStepId, boolean>>>({})

  // 每个块一个固定的报告函数：块在副作用里调用它，函数本身不变，免得块的副作用反复重跑。
  const reporters = useRef(new Map<string, (report: BlockReport | null) => void>())
  const reporterFor = (step: CharacterStepId, id: string) => {
    const key = `${step}:${id}`
    let reporter = reporters.current.get(key)
    if (!reporter) {
      reporter = (report) => setReports((old) => ({ ...old, [step]: { ...old[step], [id]: report } }))
      reporters.current.set(key, reporter)
    }
    return reporter
  }

  // 只算现在还挂着的块的报告：插件关掉后它的报告不再算数。
  const collected: Partial<Record<CharacterStepId, BlockReport[]>> = {}
  for (const { id } of characterStepDefinitions) {
    collected[id] = items[id].map((item) => reports[id]?.[item.id]).filter((report): report is BlockReport => !!report)
  }
  const steps = resolveSteps(collected)
  const current = currentStepId(steps)
  const open = expandedSteps(steps, overrides)

  // 当前一步变了（做完了一步），回到“只展开当前一步”；
  // 例外：训练做完时用户正看着模型这一步，它保持展开。切换角色或刷新后这里重新开始，按规则收起。
  const watched = useRef<CharacterStepId[]>([])
  const seen = useRef<{ steps: typeof steps; open: CharacterStepId[] }>({ steps: [], open: [] })
  useEffect(() => {
    const keep = keepOpenAfterFinish(steps, seen.current.open, watched.current)
    watched.current = watched.current.filter((id) => !keep.includes(id))
    setOverrides(Object.fromEntries(keep.map((id) => [id, true])))
  }, [current])
  useEffect(() => {
    watched.current = watchBusySteps(steps, open, watched.current)
    seen.current = { steps, open }
  })

  const toggle = (id: CharacterStepId) => setOverrides((old) => ({ ...old, [id]: !open.includes(id) }))
  const stateOf = new Map(steps.map((step) => [step.id, step]))
  const mounted = characterStepDefinitions.filter(({ id }) => items[id].length > 0)
  const loading = steps.length === 0 && mounted.length > 0

  return (
    <ol className="cstep-list" data-testid="character-steps">
      {loading ? <li className="muted small">加载中…</li> : null}
      {mounted.map(({ id, title }) => {
        const step = stateOf.get(id)
        const index = steps.findIndex((item) => item.id === id)
        const expanded = open.includes(id)
        const canOpen = !!step && (step.state !== 'blocked' || step.openable)
        return (
          <li
            key={id}
            className={`cstep cstep-${step?.state ?? 'pending'}`}
            data-testid={`step-${id}`}
            data-state={step?.state ?? 'pending'}
            data-expanded={expanded ? 'true' : 'false'}
            hidden={!step}
          >
            <div className="cstep-num">{step?.state === 'done' ? '✓' : index + 1}</div>
            <div className="cstep-head">
              <h3>{title}</h3>
              {step?.state === 'error' ? <span className="status status-danger">{stepStateLabel('error')}</span> : null}
              {step?.summary.length ? (
                <span className="cstep-summary" data-testid={`step-summary-${id}`}>
                  {step.summary.map((part, i) => (
                    <span key={i}>{part}</span>
                  ))}
                </span>
              ) : null}
              {canOpen ? (
                <button type="button" className="button button-quiet cstep-toggle" data-testid={`step-toggle-${id}`} onClick={() => toggle(id)}>
                  {expanded ? '收起' : '展开'}
                </button>
              ) : null}
            </div>
            {step?.state === 'blocked' && step.hint ? (
              <p className="cstep-why muted small" data-testid={`step-hint-${id}`}>
                {step.hint}
              </p>
            ) : null}
            <div className={id === 'model' ? 'cstep-body engine-grid' : 'cstep-body'} hidden={!expanded}>
              {items[id].map((item) => {
                const Block = item.component as ComponentType<StepBlockProps>
                return (
                  <Block
                    key={item.id}
                    character={character}
                    revision={revision}
                    changed={changed}
                    expanded={expanded}
                    report={reporterFor(id, item.id)}
                  />
                )
              })}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/** 稳定的“数据变了”回调：加一就让各块重读。 */
export function useRevision(): [number, () => void] {
  const [revision, setRevision] = useState(0)
  const changed = useCallback(() => setRevision((value) => value + 1), [])
  return [revision, changed]
}
