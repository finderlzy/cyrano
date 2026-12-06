// 参考音频这一步：有了 GSV 模型后登记。TTS 时模仿的那一句，登记时只填音频里实际说的话和语言。
// 时长和文本的检查都在后端，这里只把后端的文案原样显示出来。
import { useEffect, useRef, useState } from 'react'
import { languages, type Language, type Reference, type VoiceModel } from '@cyrano/shared'
import { apiGet, apiRequest, type StepBlockProps } from '@cyrano/client-util'
import { durationLabel, languageLabel, messageOf, referenceReport, referenceSourceLabel } from './view'

export function ReferenceBlock({ character, revision, changed, report }: StepBlockProps) {
  const [items, setItems] = useState<Reference[] | null>(null)
  const [modelCount, setModelCount] = useState(0)
  const [lastReferenceId, setLastReferenceId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [language, setLanguage] = useState<Language>(character.language)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null)
  const [deleting, setDeleting] = useState<Reference | null>(null)
  // 上传框是非受控的，换个 key 就能清空已选的文件。
  const [fileKey, setFileKey] = useState(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    Promise.all([
      apiGet<Reference[]>(`/api/gsv/references?characterId=${character.id}`),
      apiGet<VoiceModel[]>(`/api/gsv/models?characterId=${character.id}`),
      apiGet<{ referenceId: number | null }>(`/api/gsv/last-used?characterId=${character.id}`),
    ])
      .then(([list, models, last]) => {
        if (!alive.current) return
        setItems(list)
        setModelCount(models.length)
        setLastReferenceId(last.referenceId)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [character.id, revision])

  useEffect(() => {
    if (items) report(referenceReport(modelCount, items.length))
  }, [items?.length, modelCount])

  const run = async (work: () => Promise<unknown>, after?: () => void) => {
    setError(null)
    try {
      await work()
      if (!alive.current) return
      after?.()
      changed()
    } catch (reason) {
      if (alive.current) {
        setError(messageOf(reason))
        setDeleting(null)
      }
    }
  }

  const register = async () => {
    if (!file) return
    setBusy(true)
    await run(
      async () => {
        const form = new FormData()
        form.append('characterId', String(character.id))
        form.append('file', file)
        form.append('text', text)
        form.append('language', language)
        if (note) form.append('note', note)
        await apiRequest<Reference>('/api/gsv/references', { method: 'POST', body: form })
      },
      () => {
        setFile(null)
        setText('')
        setNote('')
        setFileKey((key) => key + 1)
      },
    )
    if (alive.current) setBusy(false)
  }

  return (
    <div className="stack" data-testid="references-panel">
      <div className="between">
        <p className="muted small">
          TTS 时模仿的那一句。时长需在 3 到 10 秒之间，下面填的话必须和音频里实际说的一致，否则合成时不会参考原音频的语气。
        </p>
        <span className="muted small" data-testid="reference-count">
          共 {items?.length ?? 0} 条
        </span>
      </div>

      {error ? (
        <div className="notice notice-error" data-testid="reference-error">
          {error}
        </div>
      ) : null}

      <ul className="list" data-testid="reference-list">
        {items?.map((item) => (
          <li key={item.id} className="list-block" data-testid={`reference-${item.id}`}>
            <div className="between">
              <div className="row-wrap">
                <span className="status">{languageLabel(item.language)}</span>
                <span className="status" data-testid={`reference-duration-${item.id}`}>
                  {durationLabel(item.duration)}
                </span>
                <span className="muted small">{referenceSourceLabel(item.source)}</span>
                {lastReferenceId === item.id ? (
                  <span className="status status-ok" data-testid={`reference-last-${item.id}`}>
                    上次使用
                  </span>
                ) : null}
              </div>
              <div className="row-wrap">
                <button
                  type="button"
                  className="button button-quiet"
                  data-testid={`reference-edit-${item.id}`}
                  onClick={() => setEditing({ id: item.id, text: item.text })}
                >
                  改文本
                </button>
                <button
                  type="button"
                  className="button button-quiet"
                  data-testid={`reference-delete-${item.id}`}
                  onClick={() => setDeleting(item)}
                >
                  删除
                </button>
              </div>
            </div>
            {editing?.id === item.id ? (
              <div className="row-wrap">
                <input
                  className="input"
                  data-testid={`reference-text-input-${item.id}`}
                  value={editing.text}
                  onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                />
                <button
                  type="button"
                  className="button button-primary"
                  data-testid={`reference-text-save-${item.id}`}
                  onClick={() =>
                    void run(
                      () => apiRequest<Reference>(`/api/gsv/references/${item.id}`, { method: 'PATCH', body: JSON.stringify({ text: editing.text }) }),
                      () => setEditing(null),
                    )
                  }
                >
                  保存
                </button>
                <button type="button" className="button" onClick={() => setEditing(null)}>
                  取消
                </button>
              </div>
            ) : (
              <p data-testid={`reference-text-${item.id}`}>{item.text}</p>
            )}
            {item.note ? <p className="muted small">{item.note}</p> : null}
            <audio controls preload="none" src={`/api/gsv/references/${item.id}/audio`} data-testid={`reference-audio-${item.id}`} />
          </li>
        ))}
        {items && items.length === 0 ? <li className="muted small">还没有参考音频。</li> : null}
      </ul>

      <h4>登记参考音频</h4>
      <input
        key={fileKey}
        type="file"
        accept="audio/*"
        data-testid="reference-file"
        onChange={(event) => setFile(event.target.files?.[0] ?? null)}
      />
      <div className="reference-form">
        <label className="field grow">
          参考音频里实际说的话
          <textarea
            className="input"
            rows={2}
            data-testid="reference-text"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <label className="field">
          语言
          <select
            className="input select"
            data-testid="reference-language"
            value={language}
            onChange={(event) => setLanguage(event.target.value as Language)}
          >
            {languages.map((item) => (
              <option key={item} value={item}>
                {languageLabel(item)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="row-wrap">
        <input
          className="input"
          data-testid="reference-note"
          placeholder="备注（可选）"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <button
          type="button"
          className="button button-primary"
          data-testid="reference-register"
          disabled={busy || !file}
          onClick={() => void register()}
        >
          登记
        </button>
      </div>
      <p className="muted small">已校对的切片也可以在“清洗校对”里直接登记为参考音频。</p>

      {deleting ? (
        <div className="modal-backdrop" data-testid="reference-delete-dialog">
          <div className="modal">
            <h2>删除这条参考音频？</h2>
            <p className="muted">“{deleting.text}”，删除后无法恢复。</p>
            <div className="modal-actions">
              <button type="button" className="button" onClick={() => setDeleting(null)}>
                取消
              </button>
              <button
                type="button"
                className="button button-danger"
                data-testid="reference-delete-confirm"
                onClick={() => void run(() => apiRequest<void>(`/api/gsv/references/${deleting.id}`, { method: 'DELETE' }), () => setDeleting(null))}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
