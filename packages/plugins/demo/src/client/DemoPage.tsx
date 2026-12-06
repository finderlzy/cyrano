// 示例页：列出、添加、删除记录。写法上是插件页面的最小参照。
import { useEffect, useRef, useState } from 'react'
import type { Paginated } from '@cyrano/shared'
import { ApiError, apiRequest } from '@cyrano/client-util'

interface Note {
  id: number
  text: string
  createdAt: string
}

export function DemoPage() {
  const [data, setData] = useState<Paginated<Note> | null>(null)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 页面是否还在。插件被关时页面会被卸掉，晚到的请求结果就不再更新界面。
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = async () => {
    const result = await apiRequest<Paginated<Note>>('/api/demo/notes?page=1&size=20')
    if (alive.current) setData(result)
  }

  useEffect(() => {
    load().catch((reason) => {
      if (alive.current) setError(messageOf(reason))
    })
  }, [])

  // 添加后重新拉列表，以后端为准，不在前端自己拼数据。
  const add = async () => {
    if (!text.trim()) return
    setBusy(true)
    setError(null)
    try {
      await apiRequest<Note>('/api/demo/notes', {
        method: 'POST',
        body: JSON.stringify({ text }),
      })
      setText('')
      await load()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const remove = async (id: number) => {
    setError(null)
    try {
      await apiRequest<void>(`/api/demo/notes/${id}`, { method: 'DELETE' })
      await load()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  return (
    <section className="page">
      <header className="page-header">
        <div>
          <h1>示例插件</h1>
          <p className="muted">
            这张表由示例插件通过数据库服务建立。关掉插件后接口和页面消失，数据仍在。
          </p>
        </div>
        <span className="badge" data-testid="demo-total">
          共 {data?.total ?? 0} 条
        </span>
      </header>

      {error ? (
        <div className="notice notice-error" data-testid="demo-error">
          {error}
        </div>
      ) : null}

      <div className="card">
        <div className="row">
          <input
            className="input"
            data-testid="demo-new-note"
            value={text}
            placeholder="写一条记录"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void add()
            }}
          />
          <button
            type="button"
            className="button button-primary"
            data-testid="demo-add"
            disabled={busy || !text.trim()}
            onClick={() => void add()}
          >
            添加
          </button>
        </div>

        <ul className="list" data-testid="demo-note-list">
          {data?.items.map((note) => (
            <li key={note.id} className="list-item" data-testid={`demo-note-${note.id}`}>
              <div>
                <div>{note.text}</div>
                <div className="muted small">{new Date(note.createdAt).toLocaleString()}</div>
              </div>
              <button
                type="button"
                className="button button-quiet"
                onClick={() => void remove(note.id)}
              >
                删除
              </button>
            </li>
          ))}
          {data && data.items.length === 0 ? (
            <li className="muted">还没有记录。</li>
          ) : null}
        </ul>
      </div>
    </section>
  )
}

// 取出能给用户看的错误文字。
function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}
