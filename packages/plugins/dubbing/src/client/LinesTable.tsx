// 台词表：一句一行，时间、文字、声音、状态；台词表是主角，大部分操作在这里和右边的逐句面板里做完。
// 表头上方是“生成所有需要重新生成的”；生成好的句子点播放键就能听。几百句一次排出来，在栏内滚动。
import { useRef, useState, type ReactNode } from 'react'
import { ComputeHintView, VoiceMark, useComputeHint, type DubbingLineSourceArea } from '@cyrano/client-util'
import type { DubbingDetail, DubbingLine, LineSourceInfo } from '@cyrano/shared'
import { dubbingMaterialFacts } from '@cyrano/shared'
import { Icon } from './icons'
import { lineStatus, regenerateLabel, voiceMarkKind } from './page-view'
import { clockTime } from './view'

/** 声音一栏：出声方式的小标记；沿用工程默认的写灰色的“默认”。 */
export function VoiceCell({ line }: { line: Pick<DubbingLine, 'category' | 'voiceCategory'> }) {
  if (!line.category) return <span className="muted small">没有可用的声音</span>
  const inherited = line.voiceCategory === null
  return (
    <span className={`dub-voice${inherited ? ' dub-voice-default' : ''}`}>
      <VoiceMark kind={voiceMarkKind(line.category)} />
      {inherited ? <small>默认</small> : null}
    </span>
  )
}

export function LinesTable({
  dubbing,
  lines,
  selectedId,
  playingId,
  busy,
  lineSources,
  lineSourceArea,
  onSelect,
  onRegenerate,
  onImported,
  onTask,
  error,
}: {
  dubbing: DubbingDetail
  lines: DubbingLine[] | null
  selectedId: number | null
  playingId: number | null
  /** 正在跑合成、识别或导出任务。 */
  busy: boolean
  lineSources: LineSourceInfo[]
  lineSourceArea: DubbingLineSourceArea
  onSelect(id: number): void
  onRegenerate(): void
  onImported(): void
  onTask(taskId: number, title: string): void
  error: string | null
}) {
  const audio = useRef<HTMLAudioElement>(null)
  const [src, setSrc] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const compute = useComputeHint()

  const play = (line: DubbingLine) => {
    if (line.audioDuration === null) return
    const next = `/api/dubbings/${dubbing.id}/lines/${line.id}/audio?t=${encodeURIComponent(line.updatedAt)}`
    setSrc(next)
    requestAnimationFrame(() => {
      if (!audio.current) return
      audio.current.src = next
      void audio.current.play().catch(() => undefined)
    })
  }

  // 这种材料的台词能从哪些来源换：视频加字幕导入字幕，视频或音频里有自己的台词靠识别，文稿换文稿（暂无界面）。
  const wanted = dubbingMaterialFacts[dubbing.material].lineSourceInput
  const sources = lineSources.filter((source) => source.input === wanted && lineSourceArea.get(source.id))
  const importPanel = sources.length ? (
    <div className="dub-import" data-testid="dubbing-import">
      {sources.map((source) => {
        const Import = lineSourceArea.get(source.id)!.Import
        return <Import key={source.id} dubbing={dubbing} onImported={onImported} onTask={onTask} />
      })}
    </div>
  ) : null
  const empty = lines !== null && lines.length === 0

  let rows: ReactNode = null
  if (lines) {
    rows = lines.map((line) => {
      const status = lineStatus(line)
      return (
        <div
          key={line.id}
          className={`dub-tr${line.id === selectedId ? ' dub-tr-sel' : ''}${line.id === playingId ? ' dub-tr-playing' : ''}${line.overlap ? ' dub-tr-overlap' : ''}`}
          data-testid={`line-row-${line.id}`}
          data-state={line.state}
          onClick={() => onSelect(line.id)}
        >
          <span className="dub-no">{line.index + 1}</span>
          <span className="dub-tm" data-testid={`line-time-${line.id}`}>
            {line.estimated ? <span className="muted">约 </span> : null}
            {clockTime(line.start)}
          </span>
          <span className="dub-tx">
            <button
              type="button"
              className={`dub-pb${line.audioDuration === null ? ' dub-pb-off' : ''}`}
              disabled={line.audioDuration === null}
              title={line.audioDuration === null ? '还没有生成' : '听这一句'}
              data-testid={`line-play-${line.id}`}
              onClick={(event) => {
                event.stopPropagation()
                play(line)
              }}
            >
              <Icon name="play" size={10} />
            </button>
            {line.text}
          </span>
          <span data-testid={`line-voice-${line.id}`}>
            <VoiceCell line={line} />
          </span>
          <span className="dub-st" data-testid={`line-status-${line.id}`}>
            <span className={`dub-tag dub-tag-${status.tone}`}>{status.label}</span>
            {status.reason ? (
              <small className={status.tone === 'danger' ? 'dub-bad' : 'muted'} data-testid={`line-reason-${line.id}`}>
                {status.reason}
              </small>
            ) : null}
            {line.overlap ? (
              <small className="dub-bad" data-testid={`line-overlap-${line.id}`}>
                与下一句重叠
              </small>
            ) : null}
          </span>
        </div>
      )
    })
  }

  return (
    <div className="dub-center">
      <div className="dub-tbl-top">
        <button type="button" className="button" disabled={busy || dubbing.regenerateCount === 0 || compute.blocked} data-testid="dubbing-regenerate" onClick={onRegenerate}>
          <Icon name="refresh" />
          {regenerateLabel(dubbing.regenerateCount)}
        </button>
        <ComputeHintView hint={compute.hint} />
        {importPanel ? (
          <button type="button" className="button button-quiet" data-testid="dubbing-import-toggle" onClick={() => setImportOpen((open) => !open)}>
            更换台词
          </button>
        ) : null}
        {dubbing.material === 'script' ? <span className="dub-tag dub-tag-info">时间按合成长度依次排</span> : null}
        <span className="muted small dub-tbl-count" data-testid="lines-total">
          {lines ? `共 ${lines.length} 句` : '加载中…'}
        </span>
      </div>
      {importPanel && (importOpen || (empty && !busy)) ? importPanel : null}
      {error ? (
        <div className="notice notice-error" data-testid="dubbing-error">
          {error}
        </div>
      ) : null}
      <div className="dub-tbl" data-testid="lines-table">
        <div className="dub-tr dub-tr-head">
          <span>#</span>
          <span>{dubbing.material === 'script' ? '时间（自动）' : '时间'}</span>
          <span>文字</span>
          <span>声音</span>
          <span>状态</span>
        </div>
        {rows}
        {empty ? (
          <div className="dub-empty muted">
            {dubbing.hasVideo || dubbing.material === 'audio' ? '还没有台词。' : '文稿里没有台词。'}
            {sources.length ? '用上面的导入或识别生成台词。' : ''}
          </div>
        ) : null}
      </div>
      <audio ref={audio} hidden data-testid="line-audio" src={src ?? undefined} />
    </div>
  )
}
