// 角色页分两层：没选角色时是全部角色的列表，地址带 ?id= 时是角色详情。
// 列表页一张卡片一个角色，卡片上写素材语言和已有模型；详情页去掉左栏占满宽度，四步在下面。
import { useEffect, useRef, useState } from 'react'
import type { Context } from 'cordis'
import { languages, type Language, type Character } from '@cyrano/shared'
import { apiGet, apiRequest, useQueryId } from '@cyrano/client-util'
import { CharacterDetail } from './CharacterDetail'
import { StatusLine } from './StatusLine'
import { Steps, useRevision } from './Steps'
import { languageLabel, messageOf, navigateTo } from './view'

export function CharactersPage({ ctx }: { ctx: Context }) {
  const [characters, setCharacters] = useState<Character[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [language, setLanguage] = useState<Language>('zh')
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  // 任何块改了数据就加一，各块和角色列表的小状态据此重读。
  const [revision, changed] = useRevision()
  // 从任务浮层等处跳来时，地址里带着要打开的角色。
  const queryId = useQueryId('id')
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
    if (alive.current) setCharacters(list)
    return list
  }

  useEffect(() => {
    reload().catch((reason) => alive.current && setError(messageOf(reason)))
  }, [])

  // 地址里的角色已经不在了：回到列表页。
  useEffect(() => {
    if (queryId === null || characters === null) return
    if (characters.some((item) => item.id === queryId)) return
    window.history.replaceState(null, '', '/characters')
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, [queryId, characters])

  const create = async () => {
    if (!name.trim()) return
    setBusy(true)
    setError(null)
    try {
      const created = await apiRequest<Character>('/api/characters', {
        method: 'POST',
        body: JSON.stringify({ name, language }),
      })
      await reload()
      if (alive.current) {
        setName('')
        setCreating(false)
        navigateTo(`/characters?id=${created.id}`)
      }
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const selected = queryId === null ? null : (characters?.find((item) => item.id === queryId) ?? null)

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

  return (
    <section className="page char-page" data-testid="character-page">
      {error ? (
        <div className="notice notice-error" data-testid="character-error">
          {error}
        </div>
      ) : null}

      {selected ? (
        <div className="char-detail-page">
          <CharacterDetail
            key={selected.id}
            character={selected}
            onBack={() => navigateTo('/characters')}
            onChanged={async () => {
              await reload()
            }}
            onDeleted={() => {
              navigateTo('/characters')
              void reload()
            }}
          />
          <div className="char-detail-status">
            <StatusLine character={selected} slots={ctx.characterSlots} revision={revision} />
          </div>
          <Steps key={`steps-${selected.id}`} character={selected} slots={ctx.characterSlots} revision={revision} changed={changed} />
        </div>
      ) : characters === null ? (
        <div className="card muted">加载中…</div>
      ) : characters.length === 0 ? (
        <div className="empty char-welcome" data-testid="character-empty">
          <h2>还没有角色</h2>
          <p>新建角色，导入它的语音素材，训练出它的声音。</p>
          <button type="button" className="button button-primary char-new-large" data-testid="character-empty-new" onClick={() => setCreating(true)}>
            新建角色
          </button>
          <p className="muted small">有了角色的声音之后，到“配音”里导入视频，台词会按句识别出来，再逐句换成角色的声音。</p>
        </div>
      ) : (
        <>
          <div className="char-list-head">
            <div>
              <h1>全部角色</h1>
              <p className="muted small">一个角色一张卡片；有几个模型、还差什么，都写在上面。</p>
            </div>
            <button type="button" className="button button-primary" data-testid="character-new" onClick={() => setCreating(true)}>
              + 新建角色
            </button>
          </div>
          <ul className="char-cards" data-testid="character-list">
            {characters.map((item) => (
              <li key={item.id} className="char-card" data-testid={`character-card-${item.id}`}>
                <button type="button" className="char-card-main" data-testid={`character-item-${item.id}`} onClick={() => navigateTo(`/characters?id=${item.id}`)}>
                  <span className="char-card-title">
                    <strong>{item.name}</strong>
                    <span className="status">{languageLabel(item.language)}</span>
                  </span>
                  <span className="muted small" data-testid={`character-card-status-${item.id}`}>
                    <StatusLine character={item} slots={ctx.characterSlots} revision={revision} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {creating ? dialog : null}
    </section>
  )
}
