// 参考音频这一步：从已校对的切片里挑一条，或者直接上传一条音频。
// 每条参考音频用备注当名字（后端会自动起“参考 N”），旁边能试听；能改名字和文本、删除。
import { useEffect, useRef, useState } from 'react'
import {
  REFERENCE_MAX_SECONDS,
  REFERENCE_MIN_SECONDS,
  languages,
  type Dataset,
  type Language,
  type Paginated,
  type Reference,
  type Slice,
} from '@cyrano/shared'
import { apiGet, apiRequest, type StepBlockProps } from '@cyrano/client-util'
import {
  durationLabel,
  languageLabel,
  messageOf,
  referenceCandidates,
  referenceName,
  referenceReport,
  referenceSourceLabel,
} from './view'

const PAGE_SIZE = 100

export function ReferenceBlock({ character, revision, changed, report, goTo }: StepBlockProps) {
  const [items, setItems] = useState<Reference[] | null>(null)
  const [lastReferenceId, setLastReferenceId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [language, setLanguage] = useState<Language>(character.language)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<{ id: number; name: string; text: string } | null>(null)
  const [deleting, setDeleting] = useState<Reference | null>(null)
  const [playing, setPlaying] = useState<number | null>(null)
  // 上传框是非受控的，换个 key 就能清空已选的文件。
  const [fileKey, setFileKey] = useState(0)

  // 从切片里挑一条的弹窗。
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerLoading, setPickerLoading] = useState(false)
  const [candidates, setCandidates] = useState<Slice[] | null>(null)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const [registeringId, setRegisteringId] = useState<number | null>(null)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = async () => {
    const [list, last] = await Promise.all([
      apiGet<Reference[]>(`/api/gsv/references?characterId=${character.id}`),
      apiGet<{ referenceId: number | null }>(`/api/gsv/last-used?characterId=${character.id}`).catch(() => ({ referenceId: null })),
    ])
    if (!alive.current) return
    setItems(list)
    setLastReferenceId(last.referenceId)
  }

  useEffect(() => {
    load().catch((reason) => alive.current && setError(messageOf(reason)))
  }, [character.id, revision])

  useEffect(() => {
    if (items) report(referenceReport(items.length))
  }, [items?.length])

  const run = async (work: () => Promise<unknown>, after?: () => void) => {
    setError(null)
    try {
      await work()
      if (!alive.current) return
      after?.()
      await load()
      changed()
    } catch (reason) {
      if (alive.current) {
        setError(messageOf(reason))
        setDeleting(null)
      }
    }
  }

  const register = async () => {
    if (!file) {
      setError('先选一个音频文件。')
      return
    }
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
        setUploadOpen(false)
      },
    )
    if (alive.current) setBusy(false)
  }

  // 只列已校对、没剔除、时长 3 到 10 秒的切片；分页取完再筛。
  const openPicker = async () => {
    setPickerOpen(true)
    setPickerLoading(true)
    setPickerError(null)
    setCandidates(null)
    try {
      const dataset = await apiGet<Dataset>(`/api/datasets?characterId=${character.id}`)
      const all: Slice[] = []
      for (let page = 1; ; page += 1) {
        const reply = await apiGet<Paginated<Slice>>(`/api/datasets/${dataset.id}/slices?page=${page}&size=${PAGE_SIZE}&excluded=false&reviewed=true`)
        all.push(...reply.items)
        if (all.length >= reply.total || reply.items.length === 0) break
      }
      if (alive.current) setCandidates(referenceCandidates(all))
    } catch {
      // 还没有数据集或还没有切片：当作没有可挑的，让用户去校对或直接上传。
      if (alive.current) setCandidates([])
    } finally {
      if (alive.current) setPickerLoading(false)
    }
  }

  const useSlice = async (slice: Slice) => {
    setRegisteringId(slice.id)
    setPickerError(null)
    try {
      await apiRequest<Reference>('/api/gsv/references', {
        method: 'POST',
        body: JSON.stringify({ characterId: character.id, sliceId: slice.id }),
      })
      if (!alive.current) return
      setPickerOpen(false)
      await load()
      changed()
    } catch (reason) {
      if (alive.current) setPickerError(messageOf(reason))
    } finally {
      if (alive.current) setRegisteringId(null)
    }
  }

  return (
    <div className="stack" data-testid="references-panel">
      <div className="between">
        <p className="muted small">
          TTS 会模仿参考音频的语气。时长需在 {REFERENCE_MIN_SECONDS} 到 {REFERENCE_MAX_SECONDS} 秒之间，填的话要和音频里说的一致。
        </p>
        <span className="muted small" data-testid="reference-count">
          共 {items?.length ?? 0} 条
        </span>
      </div>

      <div className="row-wrap">
        <button type="button" className="button button-primary" data-testid="reference-pick-open" onClick={() => void openPicker()}>
          从切片里挑一条
        </button>
        <button type="button" className="button" data-testid="reference-upload-open" onClick={() => setUploadOpen((value) => !value)}>
          上传音频
        </button>
      </div>

      {error ? (
        <div className="notice notice-error" data-testid="reference-error">
          {error}
        </div>
      ) : null}

      <ul className="list" data-testid="reference-list">
        {items?.map((item, index) => (
          <li key={item.id} className="list-block" data-testid={`reference-${item.id}`}>
            <div className="between">
              <div className="row-wrap">
                <strong data-testid={`reference-name-${item.id}`}>{referenceName(item, index)}</strong>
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
                  data-testid={`reference-play-${item.id}`}
                  onClick={() => setPlaying(playing === item.id ? null : item.id)}
                >
                  {playing === item.id ? '停止' : '试听'}
                </button>
                <button
                  type="button"
                  className="button button-quiet"
                  data-testid={`reference-edit-${item.id}`}
                  onClick={() => setEditing({ id: item.id, name: referenceName(item, index), text: item.text })}
                >
                  编辑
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
            {playing === item.id ? (
              <audio autoPlay controls src={`/api/gsv/references/${item.id}/audio`} data-testid={`reference-audio-${item.id}`} />
            ) : null}
            {editing?.id === item.id ? (
              <div className="row-wrap">
                <input
                  className="input"
                  placeholder="名字"
                  aria-label="名字"
                  data-testid={`reference-name-input-${item.id}`}
                  value={editing.name}
                  onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                />
                <input
                  className="input"
                  placeholder="参考音频里说的话"
                  aria-label="文本"
                  data-testid={`reference-text-input-${item.id}`}
                  value={editing.text}
                  onChange={(event) => setEditing({ ...editing, text: event.target.value })}
                />
                <button
                  type="button"
                  className="button"
                  data-testid={`reference-text-save-${item.id}`}
                  onClick={() =>
                    void run(
                      () => apiRequest<Reference>(`/api/gsv/references/${item.id}`, { method: 'PATCH', body: JSON.stringify({ text: editing.text, note: editing.name.trim() || referenceName(item, index) }) }),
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
          </li>
        ))}
        {items && items.length === 0 ? <li className="muted small">还没有参考音频。可以从切片里挑一条，或直接上传。</li> : null}
      </ul>

      {uploadOpen ? (
        <div className="card stack" data-testid="reference-upload">
          <h4>上传参考音频</h4>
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
              <textarea className="input" rows={2} data-testid="reference-text" value={text} onChange={(event) => setText(event.target.value)} />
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
              placeholder="备注（可选，会作为名字显示）"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
            <button type="button" className="button" data-testid="reference-register" disabled={busy} onClick={() => void register()}>
              {busy ? '登记中…' : '登记'}
            </button>
          </div>
        </div>
      ) : null}

      {pickerOpen ? (
        <div className="modal-backdrop" data-testid="reference-pick-dialog">
          <div className="modal stack char-pick">
            <h2>从切片里挑一条</h2>
            <p className="muted small">只列已校对、没剔除、{REFERENCE_MIN_SECONDS} 到 {REFERENCE_MAX_SECONDS} 秒的切片。</p>
            {pickerLoading ? (
              <p className="muted small">加载中…</p>
            ) : candidates && candidates.length > 0 ? (
              <ul className="list char-pick-list" data-testid="reference-pick-list">
                {candidates.map((slice) => (
                  <li key={slice.id} className="list-block" data-testid={`reference-pick-${slice.id}`}>
                    <div className="between">
                      <div className="row-wrap">
                        <strong>第 {slice.index} 段</strong>
                        <span className="status">{durationLabel(slice.duration)}</span>
                        <span className="muted small">{slice.text}</span>
                      </div>
                      <button
                        type="button"
                        className="button"
                        data-testid={`reference-use-${slice.id}`}
                        disabled={registeringId !== null}
                        onClick={() => void useSlice(slice)}
                      >
                        {registeringId === slice.id ? '登记中…' : '用这条'}
                      </button>
                    </div>
                    <audio className="slice-audio" controls preload="none" src={`/api/slices/${slice.id}/audio`} data-testid={`reference-pick-audio-${slice.id}`} />
                  </li>
                ))}
              </ul>
            ) : (
              <div className="stack">
                <p className="muted small">还没有合适的切片。先去“清洗校对”里校对，或直接上传一条音频。</p>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setPickerOpen(false)
                      goTo('clean')
                    }}
                  >
                    去校对
                  </button>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setPickerOpen(false)
                      setUploadOpen(true)
                    }}
                  >
                    上传音频
                  </button>
                </div>
              </div>
            )}
            {pickerError ? (
              <div className="notice notice-error" data-testid="reference-pick-error">
                {pickerError}
              </div>
            ) : null}
            <div className="modal-actions">
              <button type="button" className="button" onClick={() => setPickerOpen(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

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
