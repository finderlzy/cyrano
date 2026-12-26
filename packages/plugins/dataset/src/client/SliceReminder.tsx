// 语音识别前的提醒：用户还没在 cyrano 里切片就点识别时弹出，照样能识别。
// 三个选项的先后由素材时长决定（见 view.ts 的 reminderOrder），排在第一个的是主按钮。
import type { SliceReminderChoice } from './view'

const labels: Record<SliceReminderChoice, string> = {
  declared: '我的素材已经切好了',
  direct: '不切了，直接识别',
  slice: '去切片',
}

export function SliceReminder({
  order,
  onPick,
  onCancel,
}: {
  order: SliceReminderChoice[]
  onPick(choice: SliceReminderChoice): void
  onCancel(): void
}) {
  return (
    <div className="modal-backdrop" data-testid="slice-reminder">
      <div className="modal stack">
        <h2>语音识别前要不要先切片？</h2>
        <div className="stack slice-reminder-options">
          {order.map((choice, index) => (
            <button
              key={choice}
              type="button"
              className={`button${index === 0 ? ' button-primary' : ''}`}
              data-testid={`slice-reminder-${choice}`}
              onClick={() => onPick(choice)}
            >
              {labels[choice]}
            </button>
          ))}
        </div>
        <div className="modal-actions">
          <button type="button" className="button button-quiet" data-testid="slice-reminder-cancel" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
