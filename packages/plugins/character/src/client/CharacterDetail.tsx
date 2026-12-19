// 角色详情页的顶栏：← 全部角色、角色名和素材语言；右边是编辑资料、删除角色。
// 编辑资料展开在顶栏下面；删除要再确认一次（会连带删掉数据集、模型、参考音频和记录）。
import { useEffect, useRef, useState } from 'react'
import { languages, type Language, type Character } from '@cyrano/shared'
import { apiRequest } from '@cyrano/client-util'
import { languageLabel, messageOf } from './view'

export function CharacterDetail({
  character,
  onBack,
  onChanged,
  onDeleted,
}: {
  character: Character
  onBack(): void
  onChanged(): Promise<void>
  onDeleted(): void
}) {
  const [name, setName] = useState(character.name)
  const [language, setLanguage] = useState<Language>(character.language)
  const [note, setNote] = useState(character.note)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const dirty = name !== character.name || language !== character.language || note !== character.note

  const save = async () => {
    setError(null)
    setSaved(false)
    setBusy(true)
    try {
      await apiRequest<Character>(`/api/characters/${character.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, language, note }),
      })
      await onChanged()
      if (alive.current) {
        setSaved(true)
        setEditing(false)
      }
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const remove = async () => {
    setError(null)
    setBusy(true)
    try {
      await apiRequest<void>(`/api/characters/${character.id}`, { method: 'DELETE' })
      onDeleted()
    } catch (reason) {
      if (alive.current) {
        setError(messageOf(reason))
        setConfirming(false)
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return (
    <div className="char-head-wrap" data-testid="character-detail">
      <div className="char-head">
        <div className="char-head-left">
          <button type="button" className="button char-back" data-testid="character-back" onClick={onBack}>
            ← 全部角色
          </button>
          <div className="char-head-title">
            <h1 data-testid="character-title">{character.name}</h1>
            <span className="status" data-testid="character-language-tag">
              素材语言：{languageLabel(character.language)}
            </span>
          </div>
        </div>
        <div className="char-head-actions">
          <button type="button" className="button" data-testid="character-edit" onClick={() => setEditing((value) => !value)}>
            {editing ? '收起资料' : '编辑资料'}
          </button>
          <button type="button" className="button" data-testid="character-delete" onClick={() => setConfirming(true)}>
            删除角色
          </button>
        </div>
      </div>

      {error ? (
        <div className="notice notice-error char-head-error" data-testid="character-detail-error">
          {error}
        </div>
      ) : null}

      {editing ? (
        <div className="char-edit stack">
          <div className="char-edit-fields">
            <label className="field">
              名字
              <input className="input" data-testid="character-name" value={name} onChange={(event) => setName(event.target.value)} />
            </label>
            <label className="field">
              素材语言
              <select
                className="input select"
                data-testid="character-language"
                value={language}
                onChange={(event) => setLanguage(event.target.value as Language)}
              >
                {languages.map((item) => (
                  <option key={item} value={item}>
                    {languageLabel(item)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field char-edit-note">
              备注
              <input className="input" data-testid="character-note" value={note} onChange={(event) => setNote(event.target.value)} />
            </label>
          </div>
          <div className="row-wrap">
            <button
              type="button"
              className="button button-primary"
              data-testid="character-save"
              disabled={busy || !dirty || !name.trim()}
              onClick={() => void save()}
            >
              保存
            </button>
            {saved && !dirty ? <span className="muted small">已保存</span> : null}
            <button type="button" className="button button-quiet" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {confirming ? (
        <div className="modal-backdrop" data-testid="character-delete-dialog">
          <div className="modal">
            <h2>删除角色“{character.name}”？</h2>
            <p className="muted">会连带删除它的数据集、各引擎的模型和参考音频、训练记录和推理记录，删除后无法恢复。</p>
            <div className="modal-actions">
              <button type="button" className="button" onClick={() => setConfirming(false)}>
                取消
              </button>
              <button
                type="button"
                className="button button-danger"
                data-testid="character-delete-confirm"
                disabled={busy}
                onClick={() => void remove()}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
