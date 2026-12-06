// 导入 srt：选文件，已有台词表时要勾选替换才算数。
import { useState } from 'react'
import type { DubbingImportProps } from '@cyrano/client-util'
import { ApiError, apiRequest } from '@cyrano/client-util'

export function SrtImport({ dubbing, onImported }: DubbingImportProps) {
  const [file, setFile] = useState<File | null>(null)
  const [replace, setReplace] = useState(false)
  const [fileKey, setFileKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // 只有“视频加字幕”用字幕当台词；别的材料的台词来自识别或文稿。
  if (dubbing.material !== 'video-subtitle') return null

  const submit = async () => {
    if (!file) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('source', 'srt')
      if (replace) form.append('replace', 'true')
      const result = await apiRequest<{ imported: number; skipped: number }>(`/api/dubbings/${dubbing.id}/import`, {
        method: 'POST',
        body: form,
      })
      setNotice(`导入 ${result.imported} 句${result.skipped ? `，跳过 ${result.skipped} 条空字幕` : ''}`)
      setFile(null)
      setReplace(false)
      setFileKey((key) => key + 1)
      onImported()
    } catch (reason) {
      setError(reason instanceof ApiError || reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="stack" data-testid="srt-import-panel">
      <strong>导入字幕</strong>
      <input
        key={fileKey}
        className="input"
        type="file"
        accept=".srt"
        data-testid="srt-file"
        onChange={(event) => setFile(event.target.files?.[0] ?? null)}
      />
      {dubbing.lineCount > 0 ? (
        <label className="row-wrap">
          <input type="checkbox" checked={replace} data-testid="srt-replace" onChange={(event) => setReplace(event.target.checked)} />
          替换现有 {dubbing.lineCount} 句台词（已生成的声音作废）
        </label>
      ) : null}
      <button type="button" className="button" disabled={busy || !file} data-testid="srt-import" onClick={() => void submit()}>
        导入
      </button>
      {notice ? (
        <div className="notice notice-ok" data-testid="srt-notice">
          {notice}
        </div>
      ) : null}
      {error ? (
        <div className="notice notice-error" data-testid="srt-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
