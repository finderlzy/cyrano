// 配音页分两层：没选工程时是工程列表，地址带 ?id= 时是编辑页。
// 列表页一张卡片一个工程，卡片上能重命名、删除；编辑页占满宽度，工程之间的切换走地址。
import { useEffect, useRef, useState } from 'react'
import type { Character, DubbingDetail, DubbingProject } from '@cyrano/shared'
import {
  apiGet,
  apiPatch,
  apiRequest,
  useQueryId,
  type CharacterSlots,
  type DubbingLineSourceArea,
  type DubbingVoiceSourceArea,
} from '@cyrano/client-util'
import { CreateDialog } from './CreateDialog'
import { Editor } from './Editor'
import { Icon } from './icons'
import { materialIcon, sortProjects } from './page-view'
import { clockTime, messageOf, navigateTo } from './view'

export function DubbingPage({
  lineSourceArea,
  voiceSourceArea,
  characterSlots,
}: {
  lineSourceArea: DubbingLineSourceArea
  voiceSourceArea: DubbingVoiceSourceArea
  characterSlots: CharacterSlots
}) {
  const [projects, setProjects] = useState<DubbingProject[] | null>(null)
  const [characters, setCharacters] = useState<Character[] | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [creating, setCreating] = useState(false)
  const [started, setStarted] = useState<{ id: number; taskId: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 从任务浮层等处跳来时，地址里带着要打开的工程。
  const queryId = useQueryId('id')
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const loadList = async () => {
    const list = await apiGet<DubbingProject[]>('/api/dubbings')
    if (alive.current) setProjects(sortProjects(list))
    return list
  }

  useEffect(() => {
    Promise.all([loadList(), apiGet<Character[]>('/api/characters')])
      .then(([list, people]) => {
        if (!alive.current) return
        setCharacters(people)
        // 地址里指定了工程就打开它；没有就是列表页，找不到也回到列表页。
        const wanted = queryId === null ? undefined : list.find((item) => item.id === queryId)
        if (!wanted) {
          setSelectedId(null)
          if (queryId !== null) {
            window.history.replaceState(null, '', '/dubbings')
            window.dispatchEvent(new PopStateEvent('popstate'))
          }
          return
        }
        setSelectedId(wanted.id)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [])

  // 地址里的工程变了（浮层跳转、浏览器前进后退）就跟着换；没有编号就回列表。
  useEffect(() => {
    if (queryId === null) {
      setSelectedId(null)
      return
    }
    if (projects?.some((item) => item.id === queryId)) setSelectedId(queryId)
  }, [queryId, projects])

  const openProject = (id: number) => {
    setSelectedId(id)
    navigateTo(`/dubbings?id=${id}`)
  }

  const backToList = () => {
    setStarted(null)
    setSelectedId(null)
    navigateTo('/dubbings')
  }

  const created = (project: DubbingDetail, taskId: number | null) => {
    setCreating(false)
    setStarted(taskId ? { id: project.id, taskId } : null)
    setSelectedId(project.id)
    navigateTo(`/dubbings?id=${project.id}`)
    void loadList()
  }

  return (
    <section className="dub-page">
      {selectedId !== null ? (
        <Editor
          key={selectedId}
          id={selectedId}
          characters={characters ?? []}
          lineSourceArea={lineSourceArea}
          voiceSourceArea={voiceSourceArea}
          startedTaskId={started?.id === selectedId ? started.taskId : null}
          onBack={backToList}
          onChanged={() => void loadList()}
          onDeleted={() => {
            backToList()
            void loadList()
          }}
        />
      ) : (
        <>
          <div className="dub-list-head">
            <div>
              <h1>全部配音</h1>
              <p className="muted small">一个工程一张卡片；做了多少、还差多少都写在上面。</p>
            </div>
            {projects?.length ? (
              <button type="button" className="button button-primary" data-testid="dubbing-new" onClick={() => setCreating(true)}>
                新建配音
              </button>
            ) : null}
          </div>

          {error ? <div className="notice notice-error">{error}</div> : null}

          {projects === null ? (
            <div className="card muted">加载中…</div>
          ) : projects.length === 0 ? (
            <div className="empty dub-welcome" data-testid="dubbing-empty">
              <h2>还没有配音工程</h2>
              <p className="muted">选好手里的材料（视频、音频或一篇文稿）和用哪个角色，台词和声音就按材料安排好。</p>
              <button type="button" className="button button-primary dub-new-large" data-testid="dubbing-new" onClick={() => setCreating(true)}>
                新建配音
              </button>
            </div>
          ) : (
            <ul className="dub-cards" data-testid="dubbing-list">
              {projects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  onOpen={() => openProject(project.id)}
                  onChanged={async () => {
                    await loadList()
                  }}
                  onError={setError}
                />
              ))}
            </ul>
          )}
        </>
      )}

      {creating ? (
        <CreateDialog characters={characters ?? []} slots={characterSlots} onClose={() => setCreating(false)} onCreated={created} />
      ) : null}
    </section>
  )
}

/** 列表里的一张工程卡片：点卡片进编辑页，下面几个普通按钮管重命名和删除。 */
function ProjectCard({
  project,
  onOpen,
  onChanged,
  onError,
}: {
  project: DubbingProject
  onOpen(): void
  onChanged(): Promise<void>
  onError(message: string): void
}) {
  const [mode, setMode] = useState<'view' | 'rename' | 'delete'>('view')
  const [name, setName] = useState(project.title)
  const [busy, setBusy] = useState(false)

  const rename = async () => {
    const title = name.trim()
    if (!title || busy) return
    setBusy(true)
    try {
      await apiPatch(`/api/dubbings/${project.id}`, { title })
      await onChanged()
      setMode('view')
    } catch (reason) {
      onError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (busy) return
    setBusy(true)
    try {
      await apiRequest(`/api/dubbings/${project.id}`, { method: 'DELETE' })
      await onChanged()
      setMode('view')
    } catch (reason) {
      onError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="dub-card" data-testid={`dubbing-card-${project.id}`}>
      <button type="button" className="dub-card-main" data-testid={`dubbing-item-${project.id}`} onClick={onOpen}>
        <span className="dub-card-title">
          <span className="dub-item-icon" data-testid={`dubbing-item-icon-${project.id}`} data-icon={materialIcon(project.material)}>
            <Icon name={materialIcon(project.material)} />
          </span>
          <strong>{project.title}</strong>
        </span>
        <span className="muted small">
          {project.videoName} · {project.material === 'script' ? '约 ' : ''}
          {clockTime(project.duration)}
        </span>
        <span className="muted small" data-testid={`dubbing-card-progress-${project.id}`}>
          已生成 {project.readyLineCount} / {project.lineCount}
          {project.overlapCount ? <span className="dub-bad"> · {project.overlapCount} 处重叠</span> : null}
        </span>
      </button>

      {mode === 'view' ? (
        <div className="dub-card-actions">
          <button
            type="button"
            className="button button-quiet dub-small"
            data-testid={`dubbing-rename-${project.id}`}
            onClick={() => {
              setName(project.title)
              setMode('rename')
            }}
          >
            重命名
          </button>
          <button type="button" className="button button-quiet dub-small" data-testid={`dubbing-delete-${project.id}`} onClick={() => setMode('delete')}>
            删除
          </button>
        </div>
      ) : null}

      {mode === 'rename' ? (
        <div className="dub-card-actions">
          <input
            className="input"
            value={name}
            autoFocus
            data-testid={`dubbing-rename-input-${project.id}`}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void rename()
              if (event.key === 'Escape') setMode('view')
            }}
          />
          <button type="button" className="button dub-small" disabled={busy || !name.trim()} data-testid={`dubbing-rename-save-${project.id}`} onClick={() => void rename()}>
            保存
          </button>
          <button type="button" className="button button-quiet dub-small" onClick={() => setMode('view')}>
            取消
          </button>
        </div>
      ) : null}

      {mode === 'delete' ? (
        <div className="dub-card-actions">
          <span className="muted small">删除后不能恢复。</span>
          <button type="button" className="button button-danger dub-small" disabled={busy} data-testid={`dubbing-delete-confirm-${project.id}`} onClick={() => void remove()}>
            确认删除
          </button>
          <button type="button" className="button dub-small" onClick={() => setMode('view')}>
            取消
          </button>
        </div>
      ) : null}
    </li>
  )
}
