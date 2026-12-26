// 清洗流水线的一排步骤：去背景音、去混响、切片、语音识别各一块，块之间用箭头表示先后。
// 每块只放名字（带问号说明）、状态和一个按钮；按钮做什么由 view.ts 的 stepActions 决定。
import { Fragment } from 'react'
import type { PreprocessStep } from '@cyrano/shared'
import { HelpTip } from '@cyrano/client-util'
import { stepCardLabels, type StepAction, type StepCardState } from './view'

export interface StepRowItem {
  step: PreprocessStep
  state: StepCardState
  action: (StepAction & { disabled?: boolean }) | null
}

export function StepRow({ items, onAction }: { items: StepRowItem[]; onAction(action: StepAction): void }) {
  return (
    <div className="clean-steps" data-testid="preprocess-steps">
      {items.map((item, index) => (
        <Fragment key={item.step.id}>
          {index > 0 ? (
            <span className="clean-arrow" aria-hidden="true">
              →
            </span>
          ) : null}
          <div className={`clean-card clean-card-${item.state}`} data-testid={`step-${item.step.id}`} data-state={item.state}>
            <div className="row-wrap clean-card-head">
              <span className="clean-card-name">{item.step.title}</span>
              {item.step.description ? <HelpTip>{item.step.description}</HelpTip> : null}
            </div>
            <span className="clean-card-status" data-testid={`step-state-${item.step.id}`}>
              {stepCardLabels[item.state]}
            </span>
            {item.action ? (
              <button
                type="button"
                className={`button clean-step-button${item.action.primary ? ' button-primary' : ' button-quiet'}`}
                data-testid={`step-action-${item.step.id}`}
                data-action={item.action.kind}
                data-skip-step={item.action.step}
                disabled={item.action.disabled}
                onClick={() => onAction(item.action!)}
              >
                {item.action.label}
              </button>
            ) : null}
          </div>
        </Fragment>
      ))}
    </div>
  )
}
