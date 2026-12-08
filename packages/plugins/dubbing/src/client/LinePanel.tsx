// 逐句面板：选中一句时出现，分文字、声音、生成历史三块，不混在一行。
// 改文字、换声音、换模型都不自动补合成（接口带 regenerate:false），句子停在“需要重新生成”，由台词表上方的按钮统一补。
import { useEffect, useState } from 'react'
import { ComputeHintView, VoiceMark, apiGet, apiPatch, apiRequest, explainText, useComputeHint, type DubbingVoiceSourceArea } from '@cyrano/client-util'
import type { DubbingDetail, DubbingLine, DubbingLineVersion, VoiceCategory, VoiceSourceInfo } from '@cyrano/shared'
import { Icon } from './icons'
import { voiceMarkKind } from './page-view'
import { clockTime, messageOf } from './view'

function timeLabel(iso: string): string {
  const date = new Date(iso)
  const two = (value: number) => String(value).padStart(2, '0')
  return Number.isNaN(date.getTime()) ? iso : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
}

// 这一句生成失败：先说发生了什么，再说怎么办，不直接贴异常原文；原文在合成任务的日志里。
function LineFailure({ error }: { error: string }) {
  const explained = explainText(error)
  return (
    <div className="notice notice-error" data-testid="line-failure">
      <div>这一句生成失败：{explained.what}</div>
      <div className="small">{explained.next}</div>
    </div>
  )
}

function History({ dubbing, line, busy, onChanged }: { dubbing: DubbingDetail; line: DubbingLine; busy: boolean; onChanged(): void }) {
  const [versions, setVersions] = useState<DubbingLineVersion[]>([])
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    apiGet<DubbingLineVersion[]>(`/api/dubbings/${dubbing.id}/lines/${line.id}/versions`)
      .then((list) => alive && setVersions(list))
      .catch((reason) => alive && setError(messageOf(reason)))
    return () => {
      alive = false
    }
    // 生成了新一版或选了别的一版，这两个会变。
  }, [dubbing.id, line.id, line.versionId, line.versionCount])

  const select = async (versionId: number) => {
    setError(null)
    try {
      await apiRequest(`/api/dubbings/${dubbing.id}/lines/${line.id}/versions/${versionId}/select`, { method: 'POST' })
      onChanged()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  return (
    <div className="dub-blk" data-testid="line-history">
      <div className="dub-bt">生成历史（{versions.length} 版）</div>
      {versions.length === 0 ? <p className="muted small">还没有生成过。</p> : null}
      {versions.map((version, index) => (
        <div key={version.id} className={`dub-hist${version.selected ? ' dub-hist-cur' : ''}`} data-testid={`history-${version.id}`}>
          <button
            type="button"
            className="dub-pb"
            title="试听这一版"
            data-testid={`history-play-${version.id}`}
            onClick={() => setPlaying(`/api/dubbings/${dubbing.id}/lines/${line.id}/versions/${version.id}/audio`)}
          >
            <Icon name="play" size={10} />
          </button>
          <span className="dub-hist-meta">
            版本 {versions.length - index} · {timeLabel(version.createdAt)}
            {version.selected && !version.matchesCurrent ? <small className="dub-bad"> · 和现在的设置不同</small> : null}
          </span>
          {version.selected ? (
            <span className="dub-tag dub-tag-info" data-testid="history-current">
              当前
            </span>
          ) : (
            <button type="button" className="button dub-small" disabled={busy} data-testid={`history-select-${version.id}`} onClick={() => void select(version.id)}>
              选这版
            </button>
          )}
        </div>
      ))}
      {playing ? <audio autoPlay controls src={playing} className="dub-hist-audio" data-testid="history-audio" onEnded={() => setPlaying(null)} /> : null}
      {error ? <div className="notice notice-error">{error}</div> : null}
    </div>
  )
}

export function LinePanel({
  dubbing,
  line,
  voiceSources,
  voiceArea,
  busy,
  onChanged,
  onTask,
}: {
  dubbing: DubbingDetail
  line: DubbingLine | null
  voiceSources: VoiceSourceInfo[]
  voiceArea: DubbingVoiceSourceArea
  /** 正在跑合成、识别或导出任务：这时不能改台词。 */
  busy: boolean
  onChanged(): void
  onTask(taskId: number, title: string): void
}) {
  const [text, setText] = useState(line?.text ?? '')
  const [error, setError] = useState<string | null>(null)
  const compute = useComputeHint()
  useEffect(() => {
    setText(line?.text ?? '')
    setError(null)
  }, [line?.id, line?.text])

  if (!line) {
    return (
      <div className="dub-panel dub-panel-empty" data-testid="line-panel-empty">
        <p className="muted">选一句，在这里改文字、换声音、看生成历史。</p>
      </div>
    )
  }

  const patch = async (body: Record<string, unknown>) => {
    setError(null)
    try {
      await apiPatch(`/api/dubbings/${dubbing.id}/lines/${line.id}`, { ...body, regenerate: false })
      onChanged()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  const regenerateOne = async () => {
    setError(null)
    try {
      const result = await apiRequest<{ taskId: number }>(`/api/dubbings/${dubbing.id}/synthesize`, {
        method: 'POST',
        body: JSON.stringify({ lineIds: [line.id] }),
      })
      onTask(result.taskId, '重新生成这一句')
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  const choose = (category: VoiceCategory) => {
    if (category === line.category && line.voiceCategory === null) return
    // 选回工程默认的那一项，就是恢复默认。
    void patch({ voice: category === dubbing.defaultVoice ? null : category })
  }

  const LineVoice = line.voiceSource ? voiceArea.get(line.voiceSource)?.Line : undefined
  const usable = voiceSources.length > 0
  // 变声的句子位置跟着原声，改位置要先换成别的声音。
  const fixedPosition = voiceSources.find((source) => source.id === line.voiceSource)?.scope === 'track'

  return (
    <div className="dub-panel" data-testid="line-panel">
      <div className="dub-panel-head">
        <span data-testid="line-panel-title">第 {line.index + 1} 句</span>
        <span className="muted small">
          {clockTime(line.start)} – {clockTime(line.end)}
          {line.estimated ? '（自动）' : ''}
        </span>
      </div>
      {busy ? <div className="dub-panel-note muted small">正在生成或导出，完成后才能改。</div> : null}

      <div className="dub-blk">
        <div className="dub-bt">文字</div>
        <textarea className="input" rows={3} value={text} disabled={busy} data-testid="line-text" onChange={(event) => setText(event.target.value)} />
        <div className="dub-actions">
          <button type="button" className="button dub-small" disabled={busy || text === line.text || !text.trim()} data-testid="line-save" onClick={() => void patch({ text })}>
            保存文字
          </button>
        </div>
      </div>

      <div className="dub-blk">
        <div className="dub-bt">声音</div>
        <div className="dub-seg" role="group">
          {dubbing.voiceCategories.map((option) => {
            const isDefault = option.category === dubbing.defaultVoice
            const on = line.category === option.category
            return (
              <button
                key={option.category}
                type="button"
                className={on ? 'dub-seg-on' : undefined}
                aria-pressed={on}
                disabled={busy}
                data-testid={`line-voice-option-${option.category}`}
                onClick={() => choose(option.category)}
              >
                <VoiceMark kind={voiceMarkKind(option.category)} />
                {isDefault ? <small>默认</small> : null}
              </button>
            )
          })}
        </div>
        {line.voiceCategory !== null ? (
          <div className="dub-override" data-testid="line-override-note">
            这一句单独设置，不跟工程默认走 ·{' '}
            <button type="button" className="dub-link" disabled={busy} data-testid="line-restore-default" onClick={() => void patch({ voice: null })}>
              恢复默认
            </button>
          </div>
        ) : (
          <div className="muted small dub-follow">跟着工程默认走；在顶部换了默认，这一句也跟着换。</div>
        )}
        {fixedPosition ? <p className="muted small">变声的句子位置跟着原声，要调位置先换成别的声音。</p> : null}
        {line.category && line.category !== 'silent' && LineVoice ? <LineVoice dubbing={dubbing} line={line} disabled={busy} onChanged={onChanged} /> : null}
        {line.unavailableReason && line.state !== 'ready' ? (
          <div className="notice notice-error" data-testid="line-unavailable">
            {line.unavailableReason}
          </div>
        ) : null}
        {line.unavailableReason && line.state === 'ready' ? (
          <p className="muted small" data-testid="line-note">
            {line.unavailableReason}
          </p>
        ) : null}
        {line.warning ? (
          <p className="dub-bad small" data-testid="line-warning">
            {line.warning}
          </p>
        ) : null}
        {line.error ? <LineFailure error={line.error} /> : null}
        {usable && line.category !== 'silent' ? (
          <div className="dub-actions">
            <button type="button" className="button dub-small" disabled={busy || !line.synthesizable || compute.blocked} data-testid="line-regenerate" onClick={() => void regenerateOne()}>
              <Icon name="refresh" />
              重新生成这一句
            </button>
            <ComputeHintView hint={compute.hint} />
          </div>
        ) : null}
      </div>

      <History dubbing={dubbing} line={line} busy={busy} onChanged={onChanged} />
      {error ? (
        <div className="notice notice-error" data-testid="line-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
