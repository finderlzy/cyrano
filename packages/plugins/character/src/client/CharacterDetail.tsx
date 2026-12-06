// 选中的角色：标题和素材语言，资料（名字、语言、备注）的修改和删除；下面接着是四步（见 Steps）。
import { useEffect, useRef, useState } from 'react'
import { languages, type Language, type Character } from '@cyrano/shared'
import { apiRequest } from '@cyrano/client-util'
import { languageLabel, messageOf } from './view'

export function CharacterDetail({ character, onChanged }: { character: Character; onChanged: () => Promise<void> }) {
  const [name, setName] = useState(character.name)
  const [language, setLanguage] = useState<Language>(character.language)
  const [note, setNote] = useState(character.note)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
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
    try {
      await apiRequest<Character>(`/api/characters/${character.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, language, note }),
      })
      await onChanged()
      if (alive.current) setSaved(true)
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  const remove = async () => {
    setError(null)
    try {
      await apiRequest<void>(`/api/characters/${character.id}`, { method: 'DELETE' })
      await onChanged()
    } catch (reason) {
      if (alive.current) {
        setError(messageOf(reason))
        setConfirming(false)
      }
    }
  }

  return (
    <div className="stack" data-testid="character-detail">
      {error ? (
        <div className="notice notice-error" data-testid="character-detail-error">
          {error}
        </div>
      ) : null}

      <div className="detail-title">
        <h1 data-testid="character-title">{character.name}</h1>
        <span className="status" data-testid="character-language-tag">
          素材语言：{languageLabel(character.language)}
        </span>
        <div className="row-wrap detail-title-actions">
          <button type="button" className="button button-quiet" data-testid="character-edit" onClick={() => setEditing((value) => !value)}>
            {editing ? '收起资料' : '编辑资料'}
          </button>
          <button type="button" className="button button-quiet" data-testid="character-delete" onClick={() => setConfirming(true)}>
            删除角色
          </button>
        </div>
      </div>

      {editing ? (
        <div className="card stack">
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
          <label className="field">
            备注
            <input className="input" data-testid="character-note" value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
          <div className="row-wrap">
            <button
              type="button"
              className="button button-primary"
              data-testid="character-save"
              disabled={!dirty || !name.trim()}
              onClick={() => void save()}
            >
              保存
            </button>
            {saved && !dirty ? <span className="muted small">已保存</span> : null}
          </div>
        </div>
      ) : null}

      {confirming ? (
        <div className="modal-backdrop" data-testid="character-delete-dialog">
          <div className="modal">
            <h2>删除角色“{character.name}”？</h2>
            <p className="muted">
              会连带删除它的数据集、各引擎的模型和参考音频、训练记录和推理记录，删除后无法恢复。
            </p>
            <div className="modal-actions">
              <button type="button" className="button" onClick={() => setConfirming(false)}>
                取消
              </button>
              <button
                type="button"
                className="button button-danger"
                data-testid="character-delete-confirm"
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
