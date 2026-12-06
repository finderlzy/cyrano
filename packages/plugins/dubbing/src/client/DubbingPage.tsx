// 配音页：左边工程列表（每个工程前一个小图标标出视频、音频还是文稿），右边是编辑页。
// 新建配音的对话框先问手里有什么；导入、识别、声音的控件由来源插件的客户端部分放进编辑页，插件关掉随之消失。
import { useEffect, useRef, useState } from 'react'
import type { Character, DubbingDetail, DubbingProject } from '@cyrano/shared'
import { apiGet, useQueryId, type CharacterSlots, type DubbingLineSourceArea, type DubbingVoiceSourceArea } from '@cyrano/client-util'
import { CreateDialog } from './CreateDialog'
import { Editor } from './Editor'
import { Icon } from './icons'
import { materialIcon } from './page-view'
import { clockTime, messageOf } from './view'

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
    if (alive.current) setProjects(list)
    return list
  }

  useEffect(() => {
    Promise.all([loadList(), apiGet<Character[]>('/api/characters')])
      .then(([list, people]) => {
        if (!alive.current) return
        setCharacters(people)
        // 地址里指定了工程就先打开它，没有或找不到就打开第一个。
        setSelectedId((list.find((item) => item.id === queryId) ?? list[0])?.id ?? null)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [])

  // 已经在配音页时地址里的工程变了（浮层里点了另一个工程的任务），跟着换。
  useEffect(() => {
    if (queryId !== null && queryId !== selectedId && projects?.some((item) => item.id === queryId)) setSelectedId(queryId)
  }, [queryId])

  const created = (project: DubbingDetail, taskId: number | null) => {
    setCreating(false)
    setStarted(taskId ? { id: project.id, taskId } : null)
    setSelectedId(project.id)
    void loadList()
  }

  return (
    <section className="dub-page">
      <div className="dub-layout">
        <aside className="dub-side" data-testid="dubbing-list">
          <div className="between dub-side-head">
            <strong>配音工程</strong>
            <button type="button" className="button button-primary dub-small" data-testid="dubbing-new" onClick={() => setCreating(true)}>
              新建配音
            </button>
          </div>
          <ul className="list">
            {projects?.map((project) => (
              <li key={project.id}>
                <button
                  type="button"
                  className={`pick${project.id === selectedId ? ' pick-active' : ''}`}
                  data-testid={`dubbing-item-${project.id}`}
                  onClick={() => setSelectedId(project.id)}
                >
                  <span className="dub-item-title">
                    <span className="dub-item-icon" data-testid={`dubbing-item-icon-${project.id}`} data-icon={materialIcon(project.material)}>
                      <Icon name={materialIcon(project.material)} />
                    </span>
                    <strong>{project.title}</strong>
                  </span>
                  <span className="muted small">
                    {project.material === 'script' ? '约 ' : ''}
                    {clockTime(project.duration)} · {project.lineCount} 句 · 已生成 {project.readyLineCount}
                    {project.overlapCount ? ` · ${project.overlapCount} 句重叠` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <div className="dub-main">
          {error ? <div className="notice notice-error">{error}</div> : null}
          {selectedId !== null ? (
            <Editor
              key={selectedId}
              id={selectedId}
              characters={characters ?? []}
              lineSourceArea={lineSourceArea}
              voiceSourceArea={voiceSourceArea}
              startedTaskId={started?.id === selectedId ? started.taskId : null}
              onChanged={() => void loadList()}
              onDeleted={() => {
                setSelectedId(null)
                void loadList().then((list) => alive.current && setSelectedId(list[0]?.id ?? null))
              }}
            />
          ) : projects && projects.length === 0 ? (
            <div className="empty dub-welcome" data-testid="dubbing-empty">
              <h2>配音工程</h2>
              <p className="muted">
                新建配音：选好手里的材料（视频、音频或一篇文稿）和用哪个角色，台词和声音就按材料安排好。
              </p>
              <button type="button" className="button button-primary" onClick={() => setCreating(true)}>
                新建配音
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {creating ? (
        <CreateDialog characters={characters ?? []} slots={characterSlots} onClose={() => setCreating(false)} onCreated={created} />
      ) : null}
    </section>
  )
}
