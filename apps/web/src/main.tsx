// 前端入口。先装好服务和插件，再渲染界面。
// 顺序的原因：界面一出来就要有页面可显示。
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Context } from 'cordis'
import { UiService } from '@cyrano/client-util'
import { App } from './App'
import { ClientPluginLoader } from './plugin-loader'
import { ShellServiceImpl } from './shell'
import './styles.css'

async function boot() {
  const root = createRoot(document.getElementById('root')!)
  const ctx = new Context()

  try {
    // 页面登记处要先于插件存在，否则插件无处登记。
    await ctx.plugin(UiService)
    const loader = new ClientPluginLoader(ctx)
    await ctx.plugin(ShellServiceImpl, { reload: () => loader.sync() })
    await loader.sync()
  } catch (error) {
    // 起不来多半是后端没开，直接告诉用户怎么办。
    root.render(
      <div className="boot-error">
        <h1>cyrano 无法启动</h1>
        <p>{error instanceof Error ? error.message : String(error)}</p>
        <p className="muted">请确认后端已经启动，然后刷新页面。</p>
      </div>,
    )
    return
  }

  root.render(
    <StrictMode>
      <App ctx={ctx} />
    </StrictMode>,
  )
}

void boot()
