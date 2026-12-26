// 按切片校对：逐段试听、改识别文本（离开输入框自动保存）、剔除或恢复（只打标记）；可以勾选一批一起剔除。
// 标题右边是这一步唯一的主按钮“确认校对完成”。登记参考音频挪到参考音频那一步，这里不管。
import { useEffect, useState } from 'react'
import type { Dataset, Paginated, Slice } from '@cyrano/shared'
import { apiGet, apiPatch, apiRequest, useTask } from '@cyrano/client-util'
import { formatDuration, hintLabels, messageOf } from './view'

type Filter = 'all' | 'kept' | 'excluded' | 'flagged' | 'unreviewed'
const filterQuery: Record<Filter, string> = {
  all: '',
  kept: '&excluded=false',
  excluded: '&excluded=true',
  flagged: '&flagged=true',
  unreviewed: '&reviewed=false',
}
const PAGE_SIZE = 20

export function Slices({
  dataset,
  busy,
  onChange,
  primary = true,
}: {
  dataset: Dataset
  busy: boolean
  onChange(): void
  /** 这一步里没有别的主按钮时，“确认校对完成”才是主按钮。 */
  primary?: boolean
}) {
  const [page, setPage] = useState(1)
  const [filter, setFilter] = useState<Filter>('all')
  const [data, setData] = useState<Paginated<Slice> | null>(null)
  const [checked, setChecked] = useState<number[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [acting, setActing] = useState(false)
  const [recognizeTaskId, setRecognizeTaskId] = useState<number | null>(null)
  const recognizeTask = useTask(recognizeTaskId)
  const editable = dataset.status === 'idle'
  const recognizing = recognizeTaskId !== null

  const load = async () => {
    setData(await apiGet<Paginated<Slice>>(`/api/datasets/${dataset.id}/slices?page=${page}&size=${PAGE_SIZE}${filterQuery[filter]}`))
  }
  useEffect(() => {
    void load().catch((reason) => setError(messageOf(reason)))
  }, [dataset.id, dataset.status, dataset.version, dataset.sliceCount, dataset.unreviewedCount, page, filter])

  // 重新识别结束后刷新列表和数据集：文本和质检提示都变了。
  useEffect(() => {
    if (!recognizeTask) return
    if (recognizeTask.status === 'succeeded') {
      setRecognizeTaskId(null)
      setNotice('重新识别完成')
      void load()
      onChange()
    } else if (recognizeTask.status === 'failed' || recognizeTask.status === 'cancelled') {
      setRecognizeTaskId(null)
      setError(recognizeTask.error?.message ?? '重新识别没有完成')
    }
  }, [recognizeTask?.status])

  const run = async (work: () => Promise<unknown>, after?: string) => {
    setError(null)
    setNotice(null)
    try {
      await work()
      await load()
      if (after) setNotice(after)
      onChange()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  // 改文本离开输入框就存；失败写在这一行里。
  const saveText = async (id: number, text: string) => {
    await apiPatch(`/api/slices/${id}`, { text })
    await load()
    onChange()
  }

  const batch = (excluded: boolean) =>
    run(async () => {
      await apiPatch(`/api/datasets/${dataset.id}/slices`, { ids: checked, excluded })
      setChecked([])
    })

  const excludeFlagged = async () => {
    setActing(true)
    await run(async () => {
      const result = await apiRequest<{ excluded: number }>(`/api/datasets/${dataset.id}/slices/exclude-flagged`, { method: 'POST' })
      setNotice(result.excluded ? `已剔除 ${result.excluded} 段` : '没有要剔除的切片')
    })
    setActing(false)
  }

  const recognize = async () => {
    setActing(true)
    setError(null)
    setNotice(null)
    try {
      const reply = await apiRequest<{ taskId: number; count: number }>(`/api/datasets/${dataset.id}/slices/re-recognize`, {
        method: 'POST',
      })
      setRecognizeTaskId(reply.taskId)
      setNotice(`正在重新识别 ${reply.count} 段…`)
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setActing(false)
    }
  }

  // 确认校对完成：没校对的切片都算校对过，之后 TTS 就能训练。
  const reviewComplete = async () => {
    setReviewError(null)
    setActing(true)
    try {
      await apiRequest(`/api/datasets/${dataset.id}/review/complete`, { method: 'POST' })
      await load()
      onChange()
    } catch (reason) {
      setReviewError(messageOf(reason))
    } finally {
      setActing(false)
    }
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1

  return (
    <div className="stack" data-testid="slices">
      <div className="between char-slices-head">
        <h4>校对切片</h4>
        <div className="row-wrap">
          <select
            className="input select"
            data-testid="slices-filter"
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value as Filter)
              setPage(1)
            }}
          >
            <option value="all">全部</option>
            <option value="kept">未剔除</option>
            <option value="excluded">已剔除</option>
            <option value="flagged">有质检提示</option>
            <option value="unreviewed">没校对</option>
          </select>
          {editable && checked.length ? (
            <>
              <button type="button" className="button button-quiet" data-testid="slices-exclude-selected" onClick={() => void batch(true)}>
                剔除选中
              </button>
              <button type="button" className="button button-quiet" data-testid="slices-restore-selected" onClick={() => void batch(false)}>
                恢复选中
              </button>
            </>
          ) : null}
          {dataset.unreviewedCount > 0 ? (
            <button
              type="button"
              className={primary ? 'button button-primary' : 'button'}
              data-testid="review-complete"
              disabled={busy || acting || recognizing}
              onClick={() => void reviewComplete()}
            >
              确认校对完成
            </button>
          ) : null}
        </div>
      </div>
      {error ? (
        <div className="notice notice-error" data-testid="slices-error">
          {error}
        </div>
      ) : null}
      {reviewError ? (
        <div className="notice notice-error" data-testid="review-error">
          {reviewError}
        </div>
      ) : null}
      {notice ? (
        <div className="notice notice-ok" data-testid="slices-notice">
          {notice}
        </div>
      ) : null}
      {dataset.flaggedSliceCount > 0 ? (
        <div className="notice notice-warn" data-testid="slices-flagged">
          <div className="between">
            <span>有 {dataset.flaggedSliceCount} 段可能有问题，已排在最前面</span>
            <div className="row-wrap">
              {dataset.reRecognizeSliceCount > 0 ? (
                <button
                  type="button"
                  className="button button-quiet"
                  data-testid="slices-re-recognize"
                  disabled={!editable || acting || recognizing}
                  onClick={() => void recognize()}
                >
                  重新识别 {dataset.reRecognizeSliceCount} 段
                </button>
              ) : null}
              <button
                type="button"
                className="button button-quiet"
                data-testid="slices-exclude-flagged"
                disabled={!editable || acting || recognizing}
                onClick={() => void excludeFlagged()}
              >
                全部剔除
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              {editable ? <th /> : null}
              <th>#</th>
              <th>试听和文本</th>
              <th>质检和校对</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.items.map((slice) => (
              <SliceRow
                key={slice.id}
                slice={slice}
                editable={editable}
                checked={checked.includes(slice.id)}
                onCheck={(value) => setChecked((old) => (value ? [...old, slice.id] : old.filter((id) => id !== slice.id)))}
                onExclude={(excluded) => run(() => apiPatch(`/api/slices/${slice.id}`, { excluded }))}
                onSaveText={saveText}
              />
            ))}
          </tbody>
        </table>
      </div>
      {data && data.total === 0 ? <p className="muted small">没有符合条件的切片。</p> : null}
      <div className="between">
        <span className="muted small" data-testid="slices-total">
          共 {data?.total ?? 0} 段，第 {page}/{pages} 页
        </span>
        <div className="row-wrap">
          <button type="button" className="button button-quiet" data-testid="slices-prev" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <button type="button" className="button button-quiet" data-testid="slices-next" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      </div>
    </div>
  )
}

function SliceRow({
  slice,
  editable,
  checked,
  onCheck,
  onExclude,
  onSaveText,
}: {
  slice: Slice
  editable: boolean
  checked: boolean
  onCheck(value: boolean): void
  onExclude(excluded: boolean): void
  onSaveText(id: number, text: string): Promise<void>
}) {
  const [text, setText] = useState(slice.text)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setText(slice.text)
    setError(null)
  }, [slice.text])

  const save = async () => {
    if (!editable || saving) return
    const value = text.trim()
    if (value === slice.text) return
    setSaving(true)
    setError(null)
    try {
      await onSaveText(slice.id, value)
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <tr data-testid={`slice-row-${slice.id}`} className={slice.excluded ? 'muted' : undefined}>
      {editable ? (
        <td>
          <input type="checkbox" data-testid={`slice-select-${slice.id}`} checked={checked} onChange={(event) => onCheck(event.target.checked)} />
        </td>
      ) : null}
      <td className="slice-index">
        {slice.index}
        <div className="muted small">{formatDuration(slice.duration)}</div>
      </td>
      <td className="slice-main">
        {editable ? (
          <textarea
            className="input"
            rows={2}
            data-testid={`slice-text-${slice.id}`}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onBlur={() => void save()}
          />
        ) : (
          <span data-testid={`slice-text-${slice.id}`}>{slice.text}</span>
        )}
        <div className="row-wrap">
          <audio className="slice-audio" controls preload="none" src={`/api/slices/${slice.id}/audio`} data-testid={`slice-audio-${slice.id}`} />
          {saving ? <span className="muted small">保存中…</span> : null}
          {error ? (
            <span className="char-row-error small" data-testid={`slice-save-error-${slice.id}`}>
              {error}
            </span>
          ) : null}
        </div>
      </td>
      <td>
        <div className="slice-tags">
          <div className="slice-tags" data-testid={`slice-hints-${slice.id}`}>
            {slice.hints.map((hint) => (
              <span key={hint} className="status status-warn small" data-hint={hint}>
                {hintLabels[hint]}
              </span>
            ))}
          </div>
          <div data-testid={`slice-reviewed-${slice.id}`}>
            <span className={slice.reviewed ? 'muted small' : 'status status-warn small'}>{slice.reviewed ? '已校对' : '没校对'}</span>
          </div>
        </div>
      </td>
      <td className="slice-actions">
        {editable ? (
          <button type="button" className="button button-quiet" data-testid={`slice-exclude-${slice.id}`} onClick={() => onExclude(!slice.excluded)}>
            {slice.excluded ? '恢复' : '剔除'}
          </button>
        ) : null}
      </td>
    </tr>
  )
}
