// 设置页里的“插件”块：列表加开关，关掉前列出会连带停下的插件。
// 开关之后要做两件事：让外壳重新加载插件界面，再刷新这份列表。
import { useEffect, useRef, useState } from 'react'
import type { Context } from 'cordis'
import type { PluginSummary } from '@cyrano/shared'
import { ApiError, apiGet, apiPatch } from '@cyrano/client-util'

/** 等用户确认的关闭操作，以及会被连带关掉的插件。 */
interface PendingDisable {
  name: string
  dependents: string[]
}

export function PluginsBlock({ ctx }: { ctx: Context }) {
  const [plugins, setPlugins] = useState<PluginSummary[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingDisable | null>(null)
  // 页面是否还在。请求回来时页面可能已经被卸掉，那就不再更新界面。
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = async () => {
    const list = await apiGet<PluginSummary[]>('/api/plugins')
    if (alive.current) setPlugins(list)
  }

  useEffect(() => {
    refresh().catch((reason) => {
      if (alive.current) setError(messageOf(reason))
    })
  }, [])

  // 真正执行开关。顺序不能反：后端先改，外壳再同步，最后刷新列表。
  const apply = async (name: string, enabled: boolean) => {
    setBusy(name)
    setError(null)
    try {
      await apiPatch(`/api/plugins/${name}`, { enabled })
      await ctx.shell.reloadPlugins()
      if (alive.current) await refresh()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  // 用户点开关。要关且有插件依赖它时，先弹确认，不直接关。
  const requestToggle = async (plugin: PluginSummary) => {
    if (plugin.enabled) {
      try {
        const dependents = await apiGet<string[]>(
          `/api/plugins/${plugin.name}/dependents`,
        )
        if (dependents.length) {
          setPending({ name: plugin.name, dependents })
          return
        }
      } catch (reason) {
        setError(messageOf(reason))
        return
      }
    }
    await apply(plugin.name, !plugin.enabled)
  }

  const titleOf = (name: string) =>
    plugins.find((plugin) => plugin.name === name)?.title ?? name

  return (
    <div className="settings-section" data-testid="settings-plugins">
      <h2>插件</h2>
      <p className="muted">关掉插件会让依赖它的功能一并不可用，它的界面立即消失，数据保留。</p>

      {error ? (
        <div className="notice notice-error" data-testid="plugins-error">
          {error}
        </div>
      ) : null}

      <div className="box">
        {plugins.map((plugin) => (
          <div className="lrow" key={plugin.name} data-testid={`plugin-row-${plugin.name}`}>
            <div className="grow">
              <strong>{plugin.title}</strong> <span className="muted mono">{plugin.name}</span>
              <div className="muted small">
                {plugin.description}
                {plugin.dependencies.length ? `　依赖：${plugin.dependencies.join('、')}` : ''}
              </div>
            </div>
            <span
              className={plugin.running ? 'status status-ok' : plugin.enabled ? 'status status-warn' : 'status'}
              data-testid={`plugin-state-${plugin.name}`}
            >
              {plugin.running ? '运行中' : plugin.enabled ? '未运行' : '已关闭'}
            </span>
            <button
              type="button"
              className="button"
              data-testid={`plugin-toggle-${plugin.name}`}
              disabled={busy === plugin.name}
              onClick={() => void requestToggle(plugin)}
            >
              {plugin.enabled ? '关闭' : '启用'}
            </button>
          </div>
        ))}
      </div>

      {pending ? (
        <div className="modal-backdrop" data-testid="confirm-dialog">
          <div className="modal">
            <h2>确认关闭 {titleOf(pending.name)}</h2>
            <p>以下插件依赖它，会一起停下：</p>
            <ul>
              {pending.dependents.map((name) => (
                <li key={name}>{titleOf(name)}</li>
              ))}
            </ul>
            <div className="modal-actions">
              <button
                type="button"
                className="button"
                onClick={() => setPending(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="button button-danger"
                data-testid="confirm-disable"
                onClick={() => {
                  const name = pending.name
                  setPending(null)
                  void apply(name, false)
                }}
              >
                确认关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

// 取出能给用户看的错误文字。
function messageOf(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return reason instanceof Error ? reason.message : String(reason)
}
