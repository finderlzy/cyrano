// 角色页的四步：素材 → 清洗校对 → 参考音频 → 模型。
// 顶部是横向步骤条，只写序号/打勾和名字；下面只显示选中的那一步，默认选中当前该做的一步。
// 各步的内容由插件放进对应位置的块提供；块没选中时也挂着，只报告状态，不显示内容。
import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react'
import {
  characterStepDefinitions,
  currentStepId,
  resolveSteps,
  selectedStepId,
  useSlotItems,
  type BlockReport,
  type CharacterSlots,
  type CharacterStepId,
  type EngineId,
  type ListenRequest,
  type StepBlockProps,
} from '@cyrano/client-util'
import type { Character } from '@cyrano/shared'
import { ModelTrial } from './ModelTrial'
import { navigateTo } from './view'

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
    reference: useSlotItems(slots, 'reference'),
    model: useSlotItems(slots, 'model'),
  }
  const [reports, setReports] = useState<Reports>({})
  const [picked, setPicked] = useState<CharacterStepId | null>(null)
  const [listen, setListen] = useState<Record<EngineId, ListenRequest | null>>({ gsv: null, rvc: null })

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
  const mounted = characterStepDefinitions.filter(({ id }) => items[id].length > 0)
  const selected = selectedStepId(steps, picked) ?? mounted[0]?.id ?? null
  const stateOf = new Map(steps.map((step) => [step.id, step]))

  // 当前一步变了（做完了一步），没被用户点走的视图跟着它走；
  // 用户正在看的是一步已经做完的，也让位给当前一步；正在看还没做的那一步就不打扰。
  const currentRef = useRef<CharacterStepId | null>(null)
  const stepsRef = useRef(steps)
  stepsRef.current = steps
  useEffect(() => {
    const previous = currentRef.current
    currentRef.current = current
    if (previous === current) return
    // 都做完了：停在用户正看的那一步，不要跳回第一步。
    if (current === null) return
    setPicked((old) => {
      if (old === null || old === previous) return null
      return stepsRef.current.find((step) => step.id === old)?.state === 'done' ? null : old
    })
  }, [current])

  // 离开模型这一步就清掉“点行试听”的请求，回来时不重复合成。
  useEffect(() => {
    if (selected !== 'model') setListen({ gsv: null, rvc: null })
  }, [selected])

  const goTo = useCallback((id: CharacterStepId) => setPicked(id), [])
  const requestListen = useCallback((engine: EngineId, modelId: number) => {
    setListen((old) => ({ ...old, [engine]: { modelId, nonce: (old[engine]?.nonce ?? 0) + 1 } }))
  }, [])
  const listenRequest = useCallback((engine: EngineId) => listen[engine], [listen])

  return (
    <>
      <ol className="char-stepbar" data-testid="character-steps">
        {mounted.map(({ id, title }, index) => {
          const step = stateOf.get(id)
          const state = step?.state ?? 'pending'
          return (
            <li
              key={id}
              className={`char-step char-step-${state}${selected === id ? ' char-step-selected' : ''}`}
              data-testid={`step-${id}`}
              data-state={state}
              data-expanded={selected === id ? 'true' : 'false'}
              data-current={current === id ? 'true' : 'false'}
            >
              <button type="button" className="char-step-tab" data-testid={`step-toggle-${id}`} onClick={() => setPicked(id)}>
                <span className="char-step-num">{state === 'done' ? '✓' : index + 1}</span>
                <span className="char-step-title">{title}</span>
              </button>
            </li>
          )
        })}
      </ol>

      {mounted.length > 0 && steps.length === 0 ? <p className="muted small char-step-loading">加载中…</p> : null}

      {mounted.map(({ id }) => {
        const step = stateOf.get(id)
        const expanded = selected === id
        return (
          <div key={id} className="char-step-body" data-testid={`step-body-${id}`} hidden={!expanded}>
            {step?.state === 'blocked' && step.hint ? (
              <p className="char-step-why muted small" data-testid={`step-hint-${id}`}>
                {step.hint}
              </p>
            ) : null}
            {(() => {
              const blocks = items[id].map((item) => {
                const Block = item.component as ComponentType<StepBlockProps>
                return (
                  <Block
                    key={item.id}
                    character={character}
                    revision={revision}
                    changed={changed}
                    goTo={goTo}
                    requestListen={requestListen}
                    listenRequest={listenRequest}
                    expanded={expanded}
                    report={reporterFor(id, item.id)}
                  />
                )
              })
              return id === 'model' ? <div className="char-model-grid">{blocks}</div> : blocks
            })()}
            {id === 'model' && expanded ? (
              <>
                <ModelTrial
                  character={character}
                  revision={revision}
                  changed={changed}
                  slots={slots}
                  listen={listen}
                  goTo={goTo}
                  requestListen={requestListen}
                  listenRequest={listenRequest}
                />
                <div className="char-step-foot">
                  <button type="button" className="button" data-testid="character-go-dubbing" onClick={() => navigateTo('/dubbings')}>
                    去配音 →
                  </button>
                </div>
              </>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

/** 稳定的“数据变了”回调：加一就让各块重读。 */
export function useRevision(): [number, () => void] {
  const [revision, setRevision] = useState(0)
  const changed = useCallback(() => setRevision((value) => value + 1), [])
  return [revision, changed]
}
