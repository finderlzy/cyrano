// 外壳界面：导航栏、顶栏右侧的小块（任务入口等）和当前页面。
// 自己不带任何业务页面，显示什么全看插件登记了什么；导航里只有配音、角色、设置三项，由它们各自的插件登记。
import { useEffect, useState } from 'react'
import type { Context } from 'cordis'
import { addApiErrorListener, type PageDefinition, type TopbarItem } from '@cyrano/client-util'
import { currentTheme, setTheme, type Theme } from './theme'

// 环境没就绪时把用户带去的页面：设置页里有计算环境。
const SETTINGS_PATH = '/settings'

export function App({ ctx }: { ctx: Context }) {
  const [pages, setPages] = useState<PageDefinition[]>(() => ctx.ui.list())
  const [topbar, setTopbar] = useState<TopbarItem[]>(() => ctx.ui.topbarItems())
  const [path, setPath] = useState(() => window.location.pathname)

  // 插件增减页面或顶栏小块时重画。
  useEffect(
    () =>
      ctx.ui.subscribe(() => {
        setPages(ctx.ui.list())
        setTopbar(ctx.ui.topbarItems())
      }),
    [ctx],
  )

  useEffect(() => {
    // 跟随浏览器的前进后退，以及外壳服务的跳转。
    const onPopState = () => setPath(window.location.pathname)
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // 任何接口返回“环境未就绪”，都把用户带到设置页，各页面不用自己处理。
  useEffect(
    () =>
      addApiErrorListener((error) => {
        if (error.code !== 'environment_not_ready') return
        if (!ctx.ui.list().some((page) => page.path === SETTINGS_PATH)) return
        if (window.location.pathname === SETTINGS_PATH) return
        window.history.pushState(null, '', SETTINGS_PATH)
        setPath(SETTINGS_PATH)
      }),
    [ctx],
  )

  const navPages = pages.filter((page) => page.nav)

  useEffect(() => {
    // 首页和不存在的地址（比如所属插件被关了）：退到导航里的第一项，没有就停在首页。
    const known = pages.some((page) => page.path === path)
    if (known) return
    const first = navPages[0]
    if (path === '/' && !first) return
    const target = first?.path ?? '/'
    if (target === path) return
    window.history.replaceState(null, '', target)
    setPath(target)
  }, [pages, path])

  // 自己管地址切换，不引入路由库。页面少，匹配规则只有“路径全等”。
  const navigate = (next: string) => {
    if (next === path) return
    window.history.pushState(null, '', next)
    setPath(next)
  }

  const current = pages.find((page) => page.path === path)

  return (
    <div className="shell">
      <header className="topbar">
        <button type="button" className="brand" onClick={() => navPages[0] && navigate(navPages[0].path)}>
          Cyrano
        </button>
        <nav className="nav">
          {navPages.map((page) => (
            <button
              key={page.id}
              type="button"
              className={page.path === path ? 'nav-link active' : 'nav-link'}
              data-testid={`nav-${page.id}`}
              onClick={() => navigate(page.path)}
            >
              {page.nav!.label}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          {topbar.map((item) => (
            <item.component key={item.id} />
          ))}
          <ThemeToggle />
        </div>
      </header>

      <main className="main">
        {current ? <current.component key={current.id} /> : path === '/' ? <Home /> : null}
      </main>
    </div>
  )
}

// 首页：没有任何带导航的页面时才会停在这里。
function Home() {
  return (
    <section className="page">
      <header className="page-header">
        <div>
          <h1>Cyrano</h1>
          <p className="muted">现在没有可用的页面。功能由插件提供，可以随时开关；请检查插件配置。</p>
        </div>
      </header>
    </section>
  )
}

/** 顶栏最右的日间、夜间切换：日间显示月亮，夜间显示太阳。 */
function ThemeToggle() {
  const [theme, setState] = useState<Theme>(currentTheme)
  const next: Theme = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      className="theme-toggle"
      data-testid="theme-toggle"
      aria-label={next === 'dark' ? '切到夜间' : '切到日间'}
      title={next === 'dark' ? '切到夜间' : '切到日间'}
      onClick={() => {
        setTheme(next)
        setState(next)
      }}
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {theme === 'dark' ? (
          <>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
          </>
        ) : (
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        )}
      </svg>
    </button>
  )
}
