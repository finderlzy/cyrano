// 导入模型的对话框：先选名字和文件，下面列出选中的文件（文件名、大小、类型），确认后才真正导入。
// GSV 的一对权重和 RVC 的权重加索引都用它，各自只说有哪几个文件、要什么扩展名。
import { useState, type ReactNode } from 'react'
import { ApiError } from './index'
import { fileTotalText, formatFileSize } from './model-view'

export interface ImportFileField {
  key: string
  /** 这个文件是什么，例如“语言模型（GPT）”；也是确认清单里的“类型”。 */
  label: string
  /** 文件选择器接受的扩展名，例如 .ckpt。 */
  accept: string
  required: boolean
}

export interface ImportDialogProps {
  title: string
  /** 标题下面的一句说明。 */
  hint?: ReactNode
  fields: ImportFileField[]
  /** 带“备注”输入框。 */
  withNote?: boolean
  /** testid 的前缀，例如 gsv、rvc。 */
  prefix: string
  /** 确认后调用；抛错就把错误显示在对话框里，不关。 */
  onImport(values: { name: string; note: string; files: Record<string, File> }): Promise<void>
  onClose(): void
}

export interface ImportFileRow {
  /** 行的标识，也用在 testid 里。 */
  key: string | number
  name: string
  size: number
  type: string
}

/**
 * 导入确认里列出的文件：文件名、大小、类型。
 * 文件多时表在框内滚动、表头不动；showTotal 时表头上方写“共几个文件、共多大”。
 */
export function ImportFileTable({ rows, prefix, showTotal }: { rows: ImportFileRow[]; prefix: string; showTotal?: boolean }) {
  return (
    <>
      {showTotal ? (
        <div className="import-files-total" data-testid={`${prefix}-total`}>
          {fileTotalText(rows)}
        </div>
      ) : null}
      <div className="import-files" data-testid={`${prefix}-list`}>
        <div className="import-file import-file-head">
          <span>文件名</span>
          <span>大小</span>
          <span>类型</span>
        </div>
        {rows.map((row) => (
          <div key={row.key} className="import-file" data-testid={`${prefix}-item-${row.key}`}>
            <span>{row.name}</span>
            <span>{formatFileSize(row.size)}</span>
            <span>{row.type}</span>
          </div>
        ))}
      </div>
    </>
  )
}

export function ImportDialog({ title, hint, fields, withNote, prefix, onImport, onClose }: ImportDialogProps) {
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [files, setFiles] = useState<Record<string, File>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const ready = !!name.trim() && fields.every((field) => !field.required || files[field.key])
  const chosen = fields.filter((field) => files[field.key])

  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await onImport({ name: name.trim(), note, files })
      onClose()
    } catch (reason) {
      setError(reason instanceof ApiError || reason instanceof Error ? reason.message : String(reason))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid={`${prefix}-import-dialog`}>
      <div className="modal stack">
        <h2>{title}</h2>
        {hint ? <p className="muted small">{hint}</p> : null}
        <input
          className="input"
          data-testid={`${prefix}-import-name`}
          placeholder="模型名字"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        {fields.map((field) => (
          <label key={field.key} className="field">
            {field.label}
            {field.required ? '' : '（可选）'}
            <input
              type="file"
              accept={field.accept}
              data-testid={`${prefix}-import-file-${field.key}`}
              onChange={(event) => {
                const file = event.target.files?.[0]
                setFiles((old) => {
                  const next = { ...old }
                  if (file) next[field.key] = file
                  else delete next[field.key]
                  return next
                })
              }}
            />
          </label>
        ))}
        {withNote ? (
          <input
            className="input"
            data-testid={`${prefix}-import-note`}
            placeholder="备注（可选）"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        ) : null}

        {chosen.length ? (
          <ImportFileTable
            prefix={`${prefix}-import`}
            rows={chosen.map((field) => ({ key: field.key, name: files[field.key]!.name, size: files[field.key]!.size, type: field.label }))}
          />
        ) : null}

        {error ? (
          <div className="notice notice-error" data-testid={`${prefix}-import-error`}>
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="button" data-testid={`${prefix}-import-cancel`} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            data-testid={`${prefix}-import-confirm`}
            disabled={busy || !ready}
            onClick={() => void confirm()}
          >
            {busy ? '导入中…' : '确认导入'}
          </button>
        </div>
      </div>
    </div>
  )
}
