// 编辑页：顶部（工程名、角色和默认出声方式、导出）、左栏（材料和统计）、台词表、逐句面板、时间轴。
// 这里管数据：工程、全部台词、选中的一句、正在跑的任务；任务跑着时跟着刷新，合成好一句台词表和时间轴上马上就位。
import { useEffect, useRef, useState } from 'react'
import { isTaskActive, type Character, type DubbingDetail, type DubbingLine, type LineSourceInfo, type Paginated, type VoiceSourceInfo } from '@cyrano/shared'
import {
  TaskProgress,
  VoiceMark,
  apiGet,
  apiPatch,
  apiRequest,
  useTask,
  type DubbingLineSourceArea,
  type DubbingVoiceSourceArea,
} from '@cyrano/client-util'
import { ExportPanel } from './ExportPanel'
import { Icon } from './icons'
import { LinePanel } from './LinePanel'
import { LinesTable } from './LinesTable'
import { MaterialPanel } from './MaterialPanel'
import { exportButtons, synthesisProgress, voiceMarkKind } from './page-view'
import { Timeline } from './Timeline'
import { clockTime, messageOf } from './view'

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
  onChanged,
  onDeleted,
}: {
  id: number
  characters: Character[]
  lineSourceArea: DubbingLineSourceArea
  voiceSourceArea: DubbingVoiceSourceArea
  /** 刚建好就开始的任务（识别台词），进来就显示它的进度。 */
  startedTaskId: number | null
  /** 工程的名字、句数这些变了，让左边的列表重新读。 */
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
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  const sequence = useRef(0)
  const [, setVersion] = useState(0)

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
      setWatched({ id: result.taskId, title: '生成所有需要重新生成的' })
    })

  if (!detail) {
    return (
      <div className="card muted" data-testid="dubbing-loading">
        {error ?? '加载中…'}
      </div>
    )
  }

  const selected = lines?.find((line) => line.id === selectedId) ?? null
  const character = characters.find((item) => item.id === detail.characterId)
  const buttons = exportButtons(detail.exportKinds)
  const trackLines = new Set((lines ?? []).filter((line) => voiceSources.find((source) => source.id === line.voiceSource)?.scope === 'track').map((line) => line.id))

  return (
    <div className="dub-page-body" data-testid="dubbing-detail">
      <div className="dub-head">
        <div className="dub-head-title">
          <h1 data-testid="dubbing-title">{detail.title}</h1>
          <div className="muted small">
            <Icon name={detail.material === 'script' ? 'script' : detail.material === 'audio' ? 'audio' : 'video'} /> {detail.videoName} ·{' '}
            {detail.material === 'script' ? '文稿' : clockTime(detail.duration)}
          </div>
        </div>
        <div className="dub-role" data-testid="dubbing-role">
          角色：<b data-testid="dubbing-character-name">{character?.name ?? `#${detail.characterId}`}</b>
          <span className="muted small">默认</span>
          <span data-testid="dubbing-default-voice">
            {detail.defaultVoice ? <VoiceMark kind={voiceMarkKind(detail.defaultVoice)} /> : <span className="muted small">没有可用的出声方式</span>}
          </span>
          <button type="button" className="button button-quiet dub-small" data-testid="dubbing-change" onClick={() => setSettingsOpen((value) => !value)}>
            更改
          </button>
        </div>
        <div className="dub-export">
          {buttons.secondary.map((button) => (
            <button key={button.kind} type="button" className="button" data-testid={`export-secondary-${button.kind}`} onClick={() => setExportKind(button.kind)}>
              {button.label}
            </button>
          ))}
          <button type="button" className="button button-primary dub-export-main" data-testid="export-primary" onClick={() => setExportKind(buttons.primary.kind)}>
            <Icon name="download" />
            {buttons.primary.label}
          </button>
        </div>
      </div>

      {settingsOpen ? (
        <SettingsPopover
          dubbing={detail}
          characters={characters}
          voiceSources={voiceSources}
          voiceArea={voiceSourceArea}
          busy={busy}
          onChanged={() => void refresh()}
          onDeleted={onDeleted}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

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

      <div className="dub-grid">
        <MaterialPanel dubbing={detail} lines={lines ?? []} onPlaying={setPlayingId} />
        <LinesTable
          dubbing={detail}
          lines={lines}
          selectedId={selectedId}
          playingId={playingId}
          busy={busy}
          lineSources={lineSources}
          lineSourceArea={lineSourceArea}
          onSelect={setSelectedId}
          onRegenerate={regenerate}
          onImported={() => void refresh()}
          onTask={watch}
          error={error}
        />
        <LinePanel
          dubbing={detail}
          line={selected}
          voiceSources={voiceSources}
          voiceArea={voiceSourceArea}
          busy={busy}
          onChanged={() => void refresh()}
          onTask={watch}
        />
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

/** 顶部“更改”：换角色、换默认出声方式，声音来源插件放进来的默认设置，以及删除工程。 */
function SettingsPopover({
  dubbing,
  characters,
  voiceSources,
  voiceArea,
  busy,
  onChanged,
  onDeleted,
  onClose,
}: {
  dubbing: DubbingDetail
  characters: Character[]
  voiceSources: VoiceSourceInfo[]
  voiceArea: DubbingVoiceSourceArea
  busy: boolean
  onChanged(): void
  onDeleted(): void
  onClose(): void
}) {
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const patch = async (body: Record<string, unknown>) => {
    setError(null)
    try {
      await apiPatch(`/api/dubbings/${dubbing.id}`, body)
      onChanged()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }
  const remove = async () => {
    setError(null)
    try {
      await apiRequest(`/api/dubbings/${dubbing.id}`, { method: 'DELETE' })
      onDeleted()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }
  return (
    <div className="dub-settings" data-testid="dubbing-settings">
      <div className="between">
        <strong>角色和默认出声方式</strong>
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
      <div className="dub-set-foot">
        {confirm ? (
          <>
            <button type="button" className="button button-danger" disabled={busy} data-testid="dubbing-delete-confirm" onClick={() => void remove()}>
              确认删除
            </button>
            <button type="button" className="button" onClick={() => setConfirm(false)}>
              取消
            </button>
          </>
        ) : (
          <button type="button" className="button button-quiet" data-testid="dubbing-delete" onClick={() => setConfirm(true)}>
            删除工程
          </button>
        )}
      </div>
    </div>
  )
}
