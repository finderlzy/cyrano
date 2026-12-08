// 按切片校对：逐段试听、改识别文本、剔除或恢复（只打标记）；可以勾选一批一起剔除。
// 已校对且没剔除的切片可以登记为参考音频。
import { useEffect, useState } from 'react'
import type { Dataset, Paginated, Slice } from '@cyrano/shared'
import { apiGet, apiPatch, apiRequest } from '@cyrano/client-util'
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

export function Slices({ dataset, onChange }: { dataset: Dataset; onChange: () => void }) {
  const [page, setPage] = useState(1)
  const [filter, setFilter] = useState<Filter>('all')
  const [data, setData] = useState<Paginated<Slice> | null>(null)
  const [checked, setChecked] = useState<number[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const editable = dataset.status === 'idle'

  const load = async () => {
    setData(await apiGet<Paginated<Slice>>(`/api/datasets/${dataset.id}/slices?page=${page}&size=${PAGE_SIZE}${filterQuery[filter]}`))
  }
  useEffect(() => {
    void load().catch((reason) => setError(messageOf(reason)))
  }, [dataset.id, dataset.status, dataset.version, dataset.sliceCount, dataset.unreviewedCount, page, filter])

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

  const batch = (excluded: boolean) =>
    run(async () => {
      await apiPatch(`/api/datasets/${dataset.id}/slices`, { ids: checked, excluded })
      setChecked([])
    })

  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1

  return (
    <div className="stack" data-testid="slices">
      <div className="between">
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
          {editable ? (
            <>
              <button type="button" className="button" data-testid="slices-exclude-selected" disabled={!checked.length} onClick={() => void batch(true)}>
                剔除选中
              </button>
              <button type="button" className="button" data-testid="slices-restore-selected" disabled={!checked.length} onClick={() => void batch(false)}>
                恢复选中
              </button>
            </>
          ) : null}
        </div>
      </div>
      <p className="muted small">
        逐段试听，改正识别文本；其他角色的语音、杂音、读不清的段落剔除掉（只打标记，可以恢复）。
        全部看完后点“确认校对完成”，没校对的切片就都算校对过。已校对的切片可以把合适的（3 到 10 秒）登记为这个角色的参考音频。
      </p>
      {error ? (
        <div className="notice notice-error" data-testid="slices-error">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="notice notice-ok" data-testid="slices-notice">
          {notice}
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
                onPatch={(patch) => run(() => apiPatch(`/api/slices/${slice.id}`, patch))}
                onReference={() =>
                  run(
                    () =>
                      apiRequest('/api/gsv/references', {
                        method: 'POST',
                        body: JSON.stringify({ characterId: dataset.characterId, sliceId: slice.id }),
                      }),
                    `第 ${slice.index} 段已登记为参考音频`,
                  )
                }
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
  onPatch,
  onReference,
}: {
  slice: Slice
  editable: boolean
  checked: boolean
  onCheck(value: boolean): void
  onPatch(patch: { text?: string; excluded?: boolean }): void
  onReference(): void
}) {
  const [text, setText] = useState(slice.text)
  useEffect(() => setText(slice.text), [slice.text])
  const changed = text.trim() !== slice.text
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
          />
        ) : (
          <span data-testid={`slice-text-${slice.id}`}>{slice.text}</span>
        )}
        <div className="row-wrap">
          <audio className="slice-audio" controls preload="none" src={`/api/slices/${slice.id}/audio`} data-testid={`slice-audio-${slice.id}`} />
          {editable ? (
            <button
              type="button"
              className="button button-quiet"
              data-testid={`slice-save-${slice.id}`}
              disabled={!changed}
              onClick={() => onPatch({ text })}
            >
              保存
            </button>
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
          <button
            type="button"
            className="button button-quiet"
            data-testid={`slice-exclude-${slice.id}`}
            onClick={() => onPatch({ excluded: !slice.excluded })}
          >
            {slice.excluded ? '恢复' : '剔除'}
          </button>
        ) : null}
        {slice.reviewed && !slice.excluded ? (
          <button type="button" className="button button-quiet" data-testid={`slice-reference-${slice.id}`} onClick={onReference}>
            登记为参考音频
          </button>
        ) : null}
      </td>
    </tr>
  )
}
