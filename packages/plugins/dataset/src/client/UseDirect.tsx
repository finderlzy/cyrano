// “不清洗，直接用这些素材”：用户加进来的素材本来就是切好的干净短音频时，不走清洗，直接变成切片。
// 用途的选法和导入已清洗好的音频一样（给 TTS 用 / 给变声用）；旁边提醒没清洗的素材训练效果可能不好。
// link 为真时在入口处显示成蓝色链接，和“导入已清洗好的音频”一致。
// 后端要求单份不超过 30 秒、格式合格，不合格会说出是哪些文件，这里原样显示。
import { useState } from 'react'
import type { Dataset } from '@cyrano/shared'
import { apiRequest } from '@cyrano/client-util'
import { PurposeChoice, type Purpose } from './ImportCleaned'
import { messageOf } from './view'

export function UseDirectButton({ dataset, onChanged, link = false }: { dataset: Dataset; onChanged(): void; link?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className={link ? 'button button-quiet char-link' : 'button button-quiet'} data-testid="use-direct-open" onClick={() => setOpen(true)}>
        不清洗，直接用这些素材
      </button>
      {open ? (
        <UseDirectDialog
          dataset={dataset}
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false)
            onChanged()
          }}
        />
      ) : null}
    </>
  )
}

function UseDirectDialog({ dataset, onClose, onDone }: { dataset: Dataset; onClose(): void; onDone(): void }) {
  const [purpose, setPurpose] = useState<Purpose>('tts')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await apiRequest(`/api/datasets/${dataset.id}/use-materials`, { method: 'POST', body: JSON.stringify({ purpose }) })
      onDone()
    } catch (reason) {
      setError(messageOf(reason))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid="use-direct-dialog">
      <div className="modal stack">
        <h2>不清洗，直接用这些素材</h2>
        <p className="muted small">
          把还没清洗的 {dataset.pendingMaterialCount} 份素材直接当成切片，不再去背景音、去混响和切片。每份素材不能超过 30
          秒；已有的切片不动。导入后数据集版本号第二段加 1。
        </p>
        <PurposeChoice testid="use-direct" purpose={purpose} onChange={setPurpose} />
        <div className="notice notice-warn" data-testid="use-direct-warning">
          素材没有清洗，训练效果可能不好
        </div>
        {error ? (
          <div className="notice notice-error" data-testid="use-direct-error">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="button" data-testid="use-direct-cancel" onClick={onClose}>
            取消
          </button>
          <button type="button" className="button button-primary" data-testid="use-direct-confirm" disabled={busy} onClick={() => void confirm()}>
            {busy ? '处理中…' : '确认直接使用'}
          </button>
        </div>
      </div>
    </div>
  )
}
