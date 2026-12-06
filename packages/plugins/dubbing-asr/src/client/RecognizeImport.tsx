// 识别生成台词：只给台词靠识别的材料（视频里有自己的台词、一段音频）用；已有台词表时要勾选替换才算数。识别在任务里跑，进度由配音页显示。
import { useState } from 'react'
import type { DubbingImportProps } from '@cyrano/client-util'
import { ApiError, apiRequest } from '@cyrano/client-util'

export function RecognizeImport({ dubbing, onTask }: DubbingImportProps) {
  const [replace, setReplace] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (dubbing.kind !== 'voice') return null

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await apiRequest<{ taskId: number }>(`/api/dubbings/${dubbing.id}/recognize`, {
        method: 'POST',
        body: JSON.stringify({ source: 'asr', replace }),
      })
      setReplace(false)
      onTask?.(result.taskId, '识别台词')
    } catch (reason) {
      setError(reason instanceof ApiError || reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="stack" data-testid="recognize-panel">
      <strong>识别生成台词</strong>
      {dubbing.lineCount > 0 ? (
        <label className="row-wrap">
          <input
            type="checkbox"
            checked={replace}
            data-testid="recognize-replace"
            onChange={(event) => setReplace(event.target.checked)}
          />
          替换现有 {dubbing.lineCount} 句台词（已生成的声音作废）
        </label>
      ) : null}
      <button
        type="button"
        className="button button-primary"
        disabled={busy || (dubbing.lineCount > 0 && !replace)}
        data-testid="recognize"
        onClick={() => void submit()}
      >
        识别生成台词
      </button>
      {error ? (
        <div className="notice notice-error" data-testid="recognize-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
