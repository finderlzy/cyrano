// 角色页：左边是角色列表（每个角色带小状态），右边是选中角色的详情（资料和四步）；还没有角色时显示空状态，引导新建。
// 新建角色在对话框里做。四步里的内容由各插件放进角色页预留的位置，这里只管骨架。
import { useEffect, useRef, useState } from 'react'
import type { Context } from 'cordis'
import { languages, type Language, type Character } from '@cyrano/shared'
import { apiGet, apiRequest, useQueryId } from '@cyrano/client-util'
import { CharacterDetail } from './CharacterDetail'
import { StatusLine } from './StatusLine'
import { Steps, useRevision } from './Steps'
import { languageLabel, messageOf } from './view'

export function CharactersPage({ ctx }: { ctx: Context }) {
  const [characters, setCharacters] = useState<Character[] | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [language, setLanguage] = useState<Language>('zh')
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  // 任何块改了数据就加一，各块和左边列表的小状态据此重读。
  const [revision, changed] = useRevision()
  // 从任务浮层等处跳来时，地址里带着要选中的角色。
  const queryId = useQueryId('id')
  // 页面是否还在。请求回来时页面可能已被卸掉（插件被关），那就不再更新界面。
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 以后端为准：增删改之后都重新读一遍，不在前端自己拼数据。
  const reload = async () => {
    const list = await apiGet<Character[]>('/api/characters')
    if (!alive.current) return
    setCharacters(list)
    // 选中的还在就不动；没选或选中的没了，选第一个。
    setSelectedId((current) => (list.some((item) => item.id === current) ? current : (list[0]?.id ?? null)))
  }

  // 地址里的角色编号变了（或列表刚读到），就选中它。
  useEffect(() => {
    if (queryId !== null && characters?.some((item) => item.id === queryId)) setSelectedId(queryId)
  }, [queryId, characters])

  useEffect(() => {
    reload().catch((reason) => alive.current && setError(messageOf(reason)))
  }, [])

  const create = async () => {
    if (!name.trim()) return
    setBusy(true)
    setError(null)
    try {
      const created = await apiRequest<Character>('/api/characters', {
        method: 'POST',
        body: JSON.stringify({ name, language }),
      })
      setName('')
      await reload()
      if (alive.current) {
        setSelectedId(created.id)
        setCreating(false)
      }
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const selected = characters?.find((item) => item.id === selectedId) ?? null

  // 新建角色的对话框。
  const dialog = (
    <div className="modal-backdrop" data-testid="character-dialog">
      <div className="modal stack">
        <h2>新建角色</h2>
        <input
          className="input"
          data-testid="character-new-name"
          placeholder="名字"
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void create()
          }}
        />
        <div className="stack">
          <span>素材语言</span>
          <div className="row-wrap lang-row">
            <select
              className="input select"
              data-testid="character-new-language"
              value={language}
              onChange={(event) => setLanguage(event.target.value as Language)}
            >
              {languages.map((item) => (
                <option key={item} value={item}>
                  {languageLabel(item)}
                </option>
              ))}
            </select>
            <span className="muted small lang-hint">角色素材里说的是哪种语言，决定用哪个识别模型。</span>
          </div>
        </div>
        <div className="modal-actions">
          <button type="button" className="button" data-testid="character-cancel" onClick={() => setCreating(false)}>
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            data-testid="character-create"
            disabled={busy || !name.trim()}
            onClick={() => void create()}
          >
            新建
          </button>
        </div>
      </div>
    </div>
  )

  // 没有角色：空状态，告诉用户这里会放什么，并给出开始的按钮。
  if (characters && characters.length === 0) {
    return (
      <section className="page">
        {error ? (
          <div className="notice notice-error" data-testid="character-error">
            {error}
          </div>
        ) : null}
        <div className="empty" data-testid="character-empty">
          <h2>还没有角色</h2>
          <p>新建角色，导入它的语音素材，训练出它的声音。</p>
          <button type="button" className="button button-primary" data-testid="character-empty-new" onClick={() => setCreating(true)}>
            新建角色
          </button>
          <p className="muted small">有了角色的声音之后，到“配音”里导入你的视频，台词会按句识别出来，再逐句换成角色的声音。</p>
        </div>
        {creating ? dialog : null}
      </section>
    )
  }

  return (
    <section className="page char-page" data-testid="character-page">
      {error ? (
        <div className="notice notice-error" data-testid="character-error">
          {error}
        </div>
      ) : null}

      <div className="char-layout">
        <aside className="char-side">
          <div className="between char-side-head">
            <strong>角色</strong>
            <div className="row-wrap">
              <span className="muted small" data-testid="character-total">
                共 {characters?.length ?? 0} 个
              </span>
              <button type="button" className="button" data-testid="character-new" onClick={() => setCreating(true)}>
                + 新建
              </button>
            </div>
          </div>
          <ul className="list" data-testid="character-list">
            {characters?.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className={item.id === selectedId ? 'pick pick-active' : 'pick'}
                  data-testid={`character-item-${item.id}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <strong>{item.name}</strong>
                  <span className="muted small">
                    <StatusLine character={item} slots={ctx.characterSlots} revision={revision} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <div className="char-detail">
          {selected ? (
            <>
              <CharacterDetail key={selected.id} character={selected} onChanged={reload} />
              <Steps key={`steps-${selected.id}`} character={selected} slots={ctx.characterSlots} revision={revision} changed={changed} />
            </>
          ) : (
            <div className="card muted">在左边选一个角色，或新建一个。</div>
          )}
        </div>
      </div>
      {creating ? dialog : null}
    </section>
  )
}
