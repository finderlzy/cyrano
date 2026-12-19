// 编辑页：顶栏、声音栏、进度栏、视频和台词表、按需出现的单句面板、底部时间轴。
// 这里管数据：工程、全部台词、选中的一句、正在跑的任务；任务跑着时跟着刷新，合成好一句台词表和时间轴上马上就位。
import { useEffect, useRef, useState } from 'react'
import {
  isTaskActive,
  type Character,
  type DubbingDetail,
  type DubbingLine,
  type LineSourceInfo,
  type Paginated,
  type VoiceSourceInfo,
} from '@cyrano/shared'
import {
  ComputeHintView,
  TaskProgress,
  VoiceMark,
  apiGet,
  apiPatch,
  apiRequest,
  useComputeHint,
  useTask,
  type DubbingLineSourceArea,
  type DubbingVoiceSourceArea,
  type DubbingVoiceSummary,
} from '@cyrano/client-util'
import { ExportPanel } from './ExportPanel'
import { Icon } from './icons'
import { LinePanel } from './LinePanel'
import { LinesTable } from './LinesTable'
import { MaterialPanel } from './MaterialPanel'
import { exportButtons, regenerateLabel, synthesisProgress, voiceMarkKind } from './page-view'
import { Timeline } from './Timeline'
import { clockTime, messageOf, navigateTo } from './view'

const PAGE_SIZE = 100

const taskNames: Record<string, string> = {
  dubbing: '整批生成中',
  'dubbing-recognize': '识别台词中',
  export: '导出中',
}

export function Editor({
  id,
  characters,
  lineSourceArea,
  voiceSourceArea,
  startedTaskId,
  onBack,
  onChanged,
  onDeleted,
}: {
  id: number
  characters: Character[]
  lineSourceArea: DubbingLineSourceArea
  voiceSourceArea: DubbingVoiceSourceArea
  /** 刚建好就开始的任务（识别台词），进来就显示它的进度。 */
  startedTaskId: number | null
  /** 回到列表页。 */
  onBack(): void
  /** 工程的名字、句数这些变了，让列表重新读。 */
  onChanged(): void
  onDeleted(): void
}) {
  const [detail, setDetail] = useState<DubbingDetail | null>(null)
  const [lines, setLines] = useState<DubbingLine[] | null>(null)
  const [voiceSources, setVoiceSources] = useState<VoiceSourceInfo[]>([])
  const [lineSources, setLineSources] = useState<LineSourceInfo[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [playingId, setPlayingId] = useState<number | null>(null)
  const [watched, setWatched] = useState<{ id: number; title: string } | null>(startedTaskId ? { id: startedTaskId, title: '识别台词' } : null)
  const [exportKind, setExportKind] = useState<'video' | 'audio' | 'subtitle' | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [summaries, setSummaries] = useState<Record<string, DubbingVoiceSummary>>({})
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  const sequence = useRef(0)
  const reporters = useRef(new Map<string, (summary: DubbingVoiceSummary) => void>())
  const [, setVersion] = useState(0)
  const compute = useComputeHint()

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // 两个扩展位置放入或撤下界面时重画。
  useEffect(() => {
    const offA = lineSourceArea.subscribe(() => setVersion((value) => value + 1))
    const offB = voiceSourceArea.subscribe(() => setVersion((value) => value + 1))
    return () => {
      offA()
      offB()
    }
  }, [lineSourceArea, voiceSourceArea])

  const refresh = async () => {
    const mine = ++sequence.current
    try {
      const project = await apiGet<DubbingDetail>(`/api/dubbings/${id}`)
      const all: DubbingLine[] = []
      for (let page = 1; ; page += 1) {
        const reply = await apiGet<Paginated<DubbingLine>>(`/api/dubbings/${id}/lines?page=${page}&size=${PAGE_SIZE}`)
        all.push(...reply.items)
        if (all.length >= reply.total || reply.items.length === 0) break
      }
      const [voices, sources] = await Promise.all([
        apiGet<VoiceSourceInfo[]>('/api/dubbings/voice-sources'),
        apiGet<LineSourceInfo[]>('/api/dubbings/line-sources'),
      ])
      if (!alive.current || mine !== sequence.current) return
      setDetail(project)
      setLines(all)
      setVoiceSources(voices)
      setLineSources(sources)
      onChanged()
    } catch (reason) {
      if (alive.current && mine === sequence.current) setError(messageOf(reason))
    }
  }

  useEffect(() => {
    void refresh()
  }, [id])

  // 正在看的任务：工程上正在跑的那个（导出等别处发起的也算），没有就还是自己刚发起的，让失败的留着给人重试。
  const taskId = detail?.activeTaskId ?? watched?.id ?? null
  const task = useTask(taskId)
  const progress = task ? synthesisProgress(task) : null
  const taskKey = task ? `${task.status}:${progress?.completed ?? 0}` : ''
  useEffect(() => {
    if (taskKey) void refresh()
  }, [taskKey])

  const busy = !!task && isTaskActive(task.status)
  const watch = (taskId: number, title: string) => {
    setError(null)
    setWatched({ id: taskId, title })
    void refresh()
  }

  const run = async (action: () => Promise<unknown>) => {
    setError(null)
    try {
      await action()
      await refresh()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  const regenerate = () =>
    void run(async () => {
      const result = await apiRequest<{ taskId: number }>(`/api/dubbings/${id}/regenerate`, { method: 'POST' })
      setWatched({ id: result.taskId, title: '生成剩下的台词' })
    })

  const remove = async () => {
    setDeleting(true)
    setError(null)
    try {
      await apiRequest(`/api/dubbings/${id}`, { method: 'DELETE' })
      onDeleted()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setDeleting(false)
    }
  }

  // 声音来源插件报告自己的模型和参考音频：配音页不引用它们的接口，插件关掉就不显示。
  const reporterFor = (sourceId: string) => {
    let reporter = reporters.current.get(sourceId)
    if (!reporter) {
      reporter = (summary) =>
        setSummaries((old) => {
          const prev = old[sourceId]
          if (
            prev &&
            prev.loaded === summary.loaded &&
            prev.model === summary.model &&
            prev.modelCount === summary.modelCount &&
            prev.reference === summary.reference
          ) {
            return old
          }
          return { ...old, [sourceId]: summary }
        })
      reporters.current.set(sourceId, reporter)
    }
    return reporter
  }

  if (!detail) {
    return (
      <div className="card muted" data-testid="dubbing-loading">
        {error ?? '加载中…'}
      </div>
    )
  }

  const selected = lines?.find((line) => line.id === selectedId) ?? null
  const character = characters.find((item) => item.id === detail.characterId)
  const characterName = character?.name ?? `#${detail.characterId}`
  const buttons = exportButtons(detail.exportKinds)
  const trackLines = new Set((lines ?? []).filter((line) => voiceSources.find((source) => source.id === line.voiceSource)?.scope === 'track').map((line) => line.id))
  const pending = detail.regenerateCount
  const percent = detail.lineCount > 0 ? Math.min(100, Math.round((detail.readyLineCount / detail.lineCount) * 100)) : 0

  // 当前出声方式对应的声音来源；模型名、参考音频和“还没有模型”的判断都从它的报告来。
  const voiceSource = voiceSources.find((source) => source.category === detail.defaultVoice)
  const summary = voiceSource ? summaries[voiceSource.id] : undefined
  const modelName = summary?.model ?? null
  const modelMissing = summary?.loaded === true && summary.modelCount === 0
  const reference = summary?.reference ?? null

  return (
    <div className="dub-page-body" data-testid="dubbing-detail">
      {voiceSources.map((source) => {
        const Summary = voiceSourceArea.get(source.id)?.Summary
        return Summary ? <Summary key={source.id} dubbing={detail} report={reporterFor(source.id)} /> : null
      })}

      <div className="dub-head">
        <div className="dub-head-left">
          <button type="button" className="button dub-back" data-testid="dubbing-back" onClick={onBack}>
            ← 全部工程
          </button>
          <div className="dub-head-title">
            <h1 data-testid="dubbing-title">{detail.title}</h1>
            <div className="muted small">
              <Icon name={detail.material === 'script' ? 'script' : detail.material === 'audio' ? 'audio' : 'video'} /> {detail.videoName} ·{' '}
              {detail.material === 'script' ? '约 ' : ''}
              {clockTime(detail.duration)}
            </div>
          </div>
        </div>
        <div className="dub-export">
          {buttons.secondary.map((button) => (
            <button key={button.kind} type="button" className="button" data-testid={`export-secondary-${button.kind}`} onClick={() => setExportKind(button.kind)}>
              {button.label}
            </button>
          ))}
          {pending > 0 ? (
            <button type="button" className="button" data-testid="export-primary" onClick={() => setExportKind(buttons.primary.kind)}>
              <Icon name="download" />
              {buttons.primary.label}
            </button>
          ) : null}
          {confirmDelete ? (
            <>
              <button type="button" className="button button-danger" disabled={deleting} data-testid="dubbing-delete-confirm" onClick={() => void remove()}>
                确认删除
              </button>
              <button type="button" className="button" onClick={() => setConfirmDelete(false)}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="button" data-testid="dubbing-delete" onClick={() => setConfirmDelete(true)}>
              删除工程
            </button>
          )}
        </div>
      </div>

      {/* 视频放在声音栏和进度栏左边，台词表下面占满整宽，不留空白。 */}
      <div className="dub-top">
        <MaterialPanel dubbing={detail} lines={lines ?? []} onPlaying={setPlayingId} />
        <div className="dub-top-main">
      {modelMissing ? (
        <div className="dub-voice-card dub-voice-warn" data-testid="dubbing-voice">
          <div className="dub-voice-main">
            <div className="dub-voice-label">声音</div>
            <div className="dub-voice-name">
              <span data-testid="dubbing-character-name">{characterName}</span>还没有模型
            </div>
            <div className="small">先给这个角色导入模型或去训练，回来就能生成。</div>
          </div>
          <div className="dub-voice-actions">
            <button type="button" className="button" data-testid="dubbing-import-model" onClick={() => navigateTo(`/characters?id=${detail.characterId}`)}>
              导入模型
            </button>
            <button type="button" className="button button-primary" data-testid="dubbing-go-train" onClick={() => navigateTo(`/characters?id=${detail.characterId}`)}>
              去训练
            </button>
          </div>
        </div>
      ) : (
        <div className="dub-voice-card" data-testid="dubbing-voice">
          <div className="dub-voice-main">
            <div className="dub-voice-label">声音</div>
            <div className="dub-voice-name">
              <span data-testid="dubbing-character-name">{characterName}</span>
              <span className="dub-voice-dot"> · </span>
              <span data-testid="dubbing-model-name">{modelName ?? '未选择模型'}</span>
            </div>
            <div className="dub-voice-meta">
              <span data-testid="dubbing-default-voice">
                {detail.defaultVoice ? <VoiceMark kind={voiceMarkKind(detail.defaultVoice)} /> : <span className="muted small">没有可用的出声方式</span>}
              </span>
              {voiceSource?.category === 'tts' ? (
                <span className="muted small" data-testid="dubbing-reference">
                  参考：{reference ?? '还没有选参考音频'}
                </span>
              ) : null}
            </div>
          </div>
          <button type="button" className="button" data-testid="dubbing-change" onClick={() => setSettingsOpen((value) => !value)}>
            换声音
          </button>
        </div>
      )}

      {settingsOpen ? (
        <VoiceSettings
          dubbing={detail}
          characters={characters}
          voiceSources={voiceSources}
          voiceArea={voiceSourceArea}
          busy={busy}
          onChanged={() => void refresh()}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      <div className="dub-progress" data-testid="dubbing-progress">
        <div className="dub-progress-main">
          <div className="dub-progress-head" data-testid="dubbing-progress-count">
            {pending > 0 ? `还有 ${pending} 句没生成` : '台词都生成好了'}
            {detail.incompleteLineCount > pending ? <span className="muted small"> · 另有 {detail.incompleteLineCount - pending} 句还不能生成</span> : null}
          </div>
          <div className="muted small" data-testid="dubbing-progress-summary">
            已生成 {detail.readyLineCount} / {detail.lineCount}
            {detail.overlapCount ? <span className="dub-bad"> · {detail.overlapCount} 处重叠</span> : null}
          </div>
          <div className="progress dub-progress-bar">
            <div className="progress-bar" data-testid="dubbing-progress-bar" style={{ width: `${percent}%` }} />
          </div>
        </div>
        <div className="dub-progress-action">
          <ComputeHintView hint={compute.hint} />
          {!modelMissing && pending > 0 ? (
            <button type="button" className="button button-primary" disabled={busy} data-testid="dubbing-regenerate" onClick={regenerate}>
              <Icon name="refresh" />
              {regenerateLabel(pending)}
            </button>
          ) : null}
          {!modelMissing && pending === 0 && buttons.primary ? (
            <button type="button" className="button button-primary" data-testid="export-primary" onClick={() => setExportKind(buttons.primary.kind)}>
              <Icon name="download" />
              {buttons.primary.label}
            </button>
          ) : null}
        </div>
      </div>

        </div>
      </div>

      {task && task.status !== 'succeeded' ? (
        <div className="dub-stream" data-testid="dubbing-stream">
          {busy ? (
            <div className="dub-stream-line">
              <span data-testid="dubbing-stream-count">
                {taskNames[task.type] ?? '运行中'}
                {progress ? `：已完成 ${progress.completed}/${progress.total} 句，完成的句子已可直接试听` : ''}
              </span>
              {progress ? (
                <div className="progress dub-stream-bar">
                  <div className="progress-bar" style={{ width: `${progress.percent}%` }} />
                </div>
              ) : null}
            </div>
          ) : null}
          <TaskProgress task={task} title={watched?.id === task.id ? watched.title : undefined} steps={false} />
        </div>
      ) : null}

      {exportKind ? <ExportPanel dubbing={detail} focusKind={exportKind} onClose={() => setExportKind(null)} onChanged={() => void refresh()} /> : null}

      <div className={`dub-grid${selected ? ' dub-grid-line' : ''}`}>
        <LinesTable
          dubbing={detail}
          lines={lines}
          selectedId={selectedId}
          playingId={playingId}
          busy={busy}
          lineSources={lineSources}
          lineSourceArea={lineSourceArea}
          onSelect={setSelectedId}
          onImported={() => void refresh()}
          onTask={watch}
          error={error}
        />
        {selected ? (
          <LinePanel
            dubbing={detail}
            line={selected}
            voiceSources={voiceSources}
            voiceArea={voiceSourceArea}
            busy={busy}
            onChanged={() => void refresh()}
            onTask={watch}
          />
        ) : null}
      </div>

      <Timeline
        dubbing={detail}
        lines={lines ?? []}
        fixedLines={trackLines}
        disabled={busy}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onMove={(lineId, start) => void run(() => apiPatch(`/api/dubbings/${id}/lines/${lineId}`, { start, regenerate: false }))}
      />
    </div>
  )
}

/** 声音栏展开后的设置：换角色、换默认出声方式，声音来源插件放进来的模型、参考音频和变声设置。 */
function VoiceSettings({
  dubbing,
  characters,
  voiceSources,
  voiceArea,
  busy,
  onChanged,
  onClose,
}: {
  dubbing: DubbingDetail
  characters: Character[]
  voiceSources: VoiceSourceInfo[]
  voiceArea: DubbingVoiceSourceArea
  busy: boolean
  onChanged(): void
  onClose(): void
}) {
  const [error, setError] = useState<string | null>(null)
  const patch = async (body: Record<string, unknown>) => {
    setError(null)
    try {
      await apiPatch(`/api/dubbings/${dubbing.id}`, body)
      onChanged()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }
  return (
    <div className="dub-settings" data-testid="dubbing-settings">
      <div className="between">
        <strong>换声音</strong>
        <button type="button" className="button button-quiet dub-small" onClick={onClose}>
          收起
        </button>
      </div>
      {busy ? <p className="muted small">正在生成或导出，完成后才能改。</p> : null}
      <div className="dub-set-row">
        <label className="field">
          角色
          <select
            className="input select"
            value={dubbing.characterId}
            disabled={busy}
            data-testid="dubbing-character-select"
            onChange={(event) => void patch({ characterId: Number(event.target.value) })}
          >
            {characters.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          默认出声方式
          <div className="dub-seg">
            {dubbing.voiceCategories
              .filter((item) => item.category !== 'silent')
              .map((item) => (
                <button
                  key={item.category}
                  type="button"
                  className={dubbing.defaultVoice === item.category ? 'dub-seg-on' : undefined}
                  disabled={busy}
                  data-testid={`dubbing-voice-default-${item.category}`}
                  onClick={() => void patch({ defaultVoice: item.category })}
                >
                  <VoiceMark kind={voiceMarkKind(item.category)} />
                </button>
              ))}
          </div>
        </div>
      </div>
      <p className="muted small">换角色后，各句自己选的模型和参考音频清空，改用新角色的默认；已生成的句子成为需要重新生成。</p>
      {voiceSources.map((source) => {
        const Defaults = voiceArea.get(source.id)?.Defaults
        return Defaults ? <Defaults key={source.id} dubbing={dubbing} onChanged={onChanged} /> : null
      })}
      {error ? (
        <div className="notice notice-error" data-testid="dubbing-settings-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
