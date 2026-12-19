// “导入已清洗好的音频”：按钮加对话框。导入的是已经切好的干净短音频，用户在导入时选用途：
// 给 TTS 用的从识别开始，之后照常校对；给变声用的直接可训练。
// 先列出选中的文件（文件名、大小、类型），确认后才导入。角色页上的素材和清洗校对两处都有入口，用同一个。
import { useRef, useState } from 'react'
import type { Dataset } from '@cyrano/shared'
import { ImportFileTable, VoiceMark, apiRequest } from '@cyrano/client-util'
import { importFileType, messageOf } from './view'

export type Purpose = 'tts' | 'conversion'

export function ImportCleanedButton({
  dataset,
  disabled,
  onChanged,
  testid = 'import-cleaned',
  link = false,
}: {
  dataset: Dataset
  disabled?: boolean
  onChanged(): void
  /** testid 前缀，素材和清洗校对两处各用各的。 */
  testid?: string
  /** 显示成一行小字链接，而不是普通按钮。 */
  link?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={link ? 'button button-quiet char-link' : 'button button-quiet'}
        data-testid={`${testid}-open`}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        导入已清洗好的音频
      </button>
      {open ? (
        <ImportCleanedDialog
          dataset={dataset}
          testid={testid}
          onClose={() => setOpen(false)}
          onImported={() => {
            setOpen(false)
            onChanged()
          }}
        />
      ) : null}
    </>
  )
}

function ImportCleanedDialog({
  dataset,
  testid,
  onClose,
  onImported,
}: {
  dataset: Dataset
  testid: string
  onClose(): void
  onImported(): void
}) {
  const [purpose, setPurpose] = useState<Purpose>('tts')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      const form = new FormData()
      form.append('purpose', purpose)
      for (const file of files) form.append('file', file, file.name)
      await apiRequest(`/api/datasets/${dataset.id}/imports`, { method: 'POST', body: form })
      onImported()
    } catch (reason) {
      setError(messageOf(reason))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid={`${testid}-dialog`}>
      <div className="modal stack">
        <h2>导入已清洗好的音频</h2>
        <p className="muted small">已经切好、干净的短音频，不再去背景音、去混响和切片。导入后数据集版本号第二段加 1。</p>
        <PurposeChoice testid={testid} purpose={purpose} onChange={setPurpose} />
        <label className="field">
          音频文件（可以选多个）
          <input
            ref={input}
            type="file"
            multiple
            accept="audio/*"
            data-testid={`${testid}-files`}
            onChange={(event) => setFiles([...(event.target.files ?? [])])}
          />
        </label>

        {files.length ? (
          <ImportFileTable
            prefix={testid}
            showTotal={files.length > 1}
            rows={files.map((file, index) => ({ key: index, name: file.name, size: file.size, type: importFileType(file.name) }))}
          />
        ) : null}

        {error ? (
          <div className="notice notice-error" data-testid={`${testid}-error`}>
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="button" data-testid={`${testid}-cancel`} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            data-testid={`${testid}-confirm`}
            disabled={busy || !files.length}
            onClick={() => void confirm()}
          >
            {busy ? '导入中…' : '确认导入'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 两种用途的说明文案：两处弹窗共用这一份。 */
export const purposeNotes = {
  tts: '每段音频要配文字。导入后先自动识别，你校对完才能训练。训练好后，输入文字就能用这个角色的声音念出来。',
  conversion: '只学音色，不用文字，导入后就能训练。训练好后，能把一段录音变成这个角色的声音。',
  both: '两样都想要选“给 TTS 用”：这些切片变声训练也能用。反过来不行。',
}

/** 选用途：给 TTS 用、给变声用，说法、规则和说明两处（导入已清洗好的音频、不清洗直接用素材）一致。 */
export function PurposeChoice({ testid, purpose, onChange }: { testid: string; purpose: Purpose; onChange(value: Purpose): void }) {
  return (
    <div className="stack" data-testid={`${testid}-purpose-choice`}>
      {(['tts', 'conversion'] as const).map((kind) => (
        <label key={kind} className="stack purpose-option">
          <span className="row-wrap">
            <input
              type="radio"
              name={`${testid}-purpose`}
              data-testid={`${testid}-purpose-${kind}`}
              checked={purpose === kind}
              onChange={() => onChange(kind)}
            />
            <span>
              给 <VoiceMark kind={kind} /> 用
            </span>
          </span>
          <span className="muted small purpose-note" data-testid={`${testid}-purpose-note-${kind}`}>
            {purposeNotes[kind]}
          </span>
        </label>
      ))}
      <p className="muted small" data-testid={`${testid}-purpose-note-both`}>
        {purposeNotes.both}
      </p>
    </div>
  )
}
