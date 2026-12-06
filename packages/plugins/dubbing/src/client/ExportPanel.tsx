// 导出：选原音轨音量，发起一个导出任务，跟进进度，成功后给出下载链接。
// 一次导出产出这一工程能导出的全部文件（有画面是成片、音轨、字幕，没有画面是音频、字幕），顶部点哪个按钮，哪个链接就是主按钮。
// 还有不能出声的句子时要先勾选“照常导出”，把它们当没有配音。
import { useEffect, useRef, useState } from 'react'
import { isTaskActive, type DubbingDetail, type DubbingExport, type DubbingExportKind } from '@cyrano/shared'
import { TaskProgress, apiGet, apiRequest, useTask } from '@cyrano/client-util'
import { messageOf, sizeLabel } from './view'

const kindLabels: Record<string, string> = { video: '成片', audio: '配音音轨', subtitle: '字幕' }
const kindLabelsNoVideo: Record<string, string> = { audio: '音频', subtitle: '字幕' }

const statusLabels: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
}

export function ExportPanel({
  dubbing,
  focusKind,
  onClose,
  onChanged,
}: {
  dubbing: DubbingDetail
  focusKind: DubbingExportKind
  onClose(): void
  onChanged(): void
}) {
  const labels = dubbing.hasVideo ? kindLabels : kindLabelsNoVideo
  const [exports, setExports] = useState<DubbingExport[]>([])
  const [volume, setVolume] = useState('1')
  const [allowIncomplete, setAllowIncomplete] = useState(false)
  const [currentTaskId, setCurrentTaskId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const task = useTask(currentTaskId)
  const settled = useRef(false)

  const load = async () => {
    setExports(await apiGet<DubbingExport[]>(`/api/dubbings/${dubbing.id}/exports`))
  }

  useEffect(() => {
    setCurrentTaskId(null)
    setExports([])
    setError(null)
    load().catch((reason) => setError(messageOf(reason)))
  }, [dubbing.id])

  // 还有导出任务没结束时轮询列表；任务结束就停。
  useEffect(() => {
    if (!exports.some((item) => isTaskActive(item.status))) return
    const timer = setInterval(() => void load().catch(() => undefined), 1500)
    return () => clearInterval(timer)
  }, [exports])

  // 当前任务结束时把列表换成最新的一份。
  useEffect(() => {
    if (!task || isTaskActive(task.status) || settled.current) return
    settled.current = true
    void load()
    onChanged()
  }, [task?.status])

  const start = async () => {
    const value = Number(volume)
    if (!Number.isFinite(value) || value < 0 || value > 2) {
      setError('原音轨音量要在 0 到 2 之间')
      return
    }
    setBusy(true)
    setError(null)
    settled.current = false
    try {
      const record = await apiRequest<DubbingExport>(`/api/dubbings/${dubbing.id}/exports`, {
        method: 'POST',
        body: JSON.stringify({ originalVolume: value, allowIncomplete }),
      })
      setCurrentTaskId(record.taskId)
      await load()
      onChanged()
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const incomplete = dubbing.incompleteLineCount

  return (
    <div className="card stack dub-export" data-testid="export-panel">
      <div className="between">
        <h2>导出</h2>
        <button type="button" className="button button-quiet" data-testid="export-close" onClick={onClose}>
          收起
        </button>
      </div>
      <span className="muted small">
        {dubbing.hasVideo ? '成片、配音音轨、字幕三个文件一起导出；画面不重新编码。' : '配音音频和字幕两个文件一起导出。'}
      </span>

      {incomplete > 0 ? (
        <div className="notice" data-testid="export-incomplete">
          还有 {incomplete} 句不能出声，导出时会被当作没有配音。
          <label className="row-wrap" style={{ marginTop: 8 }}>
            <input
              type="checkbox"
              checked={allowIncomplete}
              data-testid="export-allow-incomplete"
              onChange={(event) => setAllowIncomplete(event.target.checked)}
            />
            照常导出
          </label>
        </div>
      ) : null}

      <div className="row-wrap">
        {dubbing.hasVideo ? (
        <label className="field">
          原音轨音量（0 到 2）
          <input
            className="input"
            style={{ width: 110 }}
            type="number"
            min={0}
            max={2}
            step={0.1}
            value={volume}
            data-testid="export-volume"
            onChange={(event) => setVolume(event.target.value)}
          />
        </label>
        ) : null}
        <button
          type="button"
          className="button button-primary"
          disabled={busy}
          data-testid="export-start"
          onClick={() => void start()}
        >
          导出
        </button>
      </div>

      {error ? (
        <div className="notice notice-error" data-testid="export-error">
          {error}
        </div>
      ) : null}

      {task ? <TaskProgress task={task} title="本次导出" /> : null}

      <ul className="list" data-testid="export-list">
        {exports.map((record) => (
          <li key={record.id} className="list-block" data-testid={`export-item-${record.id}`}>
            <div className="between">
              <div className="row-wrap">
                <strong>导出 #{record.id}</strong>
                <span className="status" data-testid={`export-status-${record.id}`}>
                  {statusLabels[record.status] ?? record.status}
                </span>
                {dubbing.hasVideo ? <span className="muted small">原音轨音量 {record.originalVolume}</span> : null}
                {record.allowIncomplete ? <span className="muted small">允许缺句</span> : null}
              </div>
            </div>
            {record.files ? (
              <div className="row-wrap">
                {record.files.map((file) => (
                  <a
                    key={file.kind}
                    className={file.kind === focusKind ? 'button button-primary' : 'button'}
                    href={file.url}
                    data-testid={`export-${file.kind}-${record.id}`}
                    download={file.name}
                  >
                    下载{labels[file.kind] ?? file.kind}（{sizeLabel(file.size)}）
                  </a>
                ))}
              </div>
            ) : (
              <span className="muted small">任务成功后这里出现下载链接。</span>
            )}
          </li>
        ))}
        {exports.length === 0 ? <li className="muted">还没有导出过。</li> : null}
      </ul>
    </div>
  )
}
