// 前端插件的公共工具：页面登记、接口请求。
// 和后端对称：插件登记页面，卸载时自动撤销。
import type { ComponentType } from 'react'
import { Service, type Context } from 'cordis'
import type { ErrorBody } from '@cyrano/shared'

/** 出现在导航栏里的信息。不填则页面存在但不进导航。 */
export interface PageNav {
  label: string
  order: number
}

export interface PageDefinition {
  id: string
  path: string
  title: string
  nav?: PageNav
  component: ComponentType
}

/** 顶栏右侧的一小块，例如任务入口。 */
export interface TopbarItem {
  id: string
  order: number
  component: ComponentType
}

/** 任务所属的角色或配音工程：由各自的插件登记，任务浮层据此显示名字、跳回去。 */
export interface TaskOwner {
  /** 对应任务的 belongsTo.type，例如 character、dubbing。 */
  type: string
  /** 显示用的类别名，例如“角色”。 */
  label: string
  /** 跳回去的地址。 */
  path(id: number): string
  /** 现有的全部所属者，编号对名字。读不到时抛错。 */
  names(): Promise<Map<number, string>>
}

// 页面登记处。插件往这里加页面，外壳从这里读页面。
// 外壳和插件互不认识，只通过它打交道。
export class UiService extends Service {
  private readonly pages = new Map<string, PageDefinition>()
  private readonly topbar = new Map<string, TopbarItem>()
  private readonly owners = new Map<string, TaskOwner>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'ui')
  }

  // 登记顶栏右侧的一块。撤销方式同页面。
  addTopbarItem(item: TopbarItem): void {
    this.ctx.effect(() => {
      this.topbar.set(item.id, item)
      this.notify()
      return () => {
        if (this.topbar.get(item.id) !== item) return
        this.topbar.delete(item.id)
        this.notify()
      }
    }, `ui.addTopbarItem(${item.id})`)
  }

  topbarItems(): TopbarItem[] {
    return [...this.topbar.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  // 登记任务的所属者。撤销方式同页面。
  addTaskOwner(owner: TaskOwner): void {
    this.ctx.effect(() => {
      this.owners.set(owner.type, owner)
      this.notify()
      return () => {
        if (this.owners.get(owner.type) !== owner) return
        this.owners.delete(owner.type)
        this.notify()
      }
    }, `ui.addTaskOwner(${owner.type})`)
  }

  taskOwner(type: string): TaskOwner | undefined {
    return this.owners.get(type)
  }

  // 登记页面。撤销动作挂在调用方名下，插件一卸载页面就消失，插件自己不用写清理。
  addPage(page: PageDefinition): void {
    this.ctx.effect(() => {
      this.pages.set(page.id, page)
      this.notify()
      return () => {
        // 同一个编号被别人重新登记过，就不要误删别人的页面。
        if (this.pages.get(page.id) !== page) return
        this.pages.delete(page.id)
        this.notify()
      }
    }, `ui.addPage(${page.id})`)
  }

  // 按导航顺序排，不进导航的排最后，顺序相同再按标题排。
  list(): PageDefinition[] {
    return [...this.pages.values()].sort((a, b) => {
      const orderA = a.nav?.order ?? Number.MAX_SAFE_INTEGER
      const orderB = b.nav?.order ?? Number.MAX_SAFE_INTEGER
      return orderA - orderB || a.title.localeCompare(b.title, 'zh')
    })
  }

  // 页面增减时通知外壳重画。返回值用来取消订阅。
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}

/** 外壳提供的能力：重新同步插件。开关插件后调用。 */
export interface ShellService {
  reloadPlugins(): Promise<void>
  /** 跳到某个地址（可带查询串），不刷新页面。replace 为真时替换当前历史记录，不留后退的一步。 */
  navigate(path: string, options?: { replace?: boolean }): void
}

declare module 'cordis' {
  interface Context {
    ui: UiService
    shell: ShellService
  }
}

// 后端错误响应在前端的对应物。带着错误码，调用方可以按码区分处理。
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(status: number, body: ErrorBody) {
    super(body.message)
    this.name = 'ApiError'
    this.status = status
    this.code = body.code
    this.details = body.details
  }
}

type ApiErrorListener = (error: ApiError) => void
const apiErrorListeners = new Set<ApiErrorListener>()

/**
 * 订阅所有接口请求的失败。外壳靠它在“环境未就绪”时把用户引到环境页，
 * 各个页面不用自己处理这件事。返回取消订阅的函数。
 */
export function addApiErrorListener(listener: ApiErrorListener): () => void {
  apiErrorListeners.add(listener)
  return () => apiErrorListeners.delete(listener)
}

// 所有接口请求都走这里。
// 成功返回数据，失败一律抛 ApiError，调用方只需处理这一种错误。
export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers)
  // 表单不能手动指定内容类型：边界参数要由浏览器补，写死了服务端就解析不了。
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(path, { ...init, headers })
  // 204 没有内容，不解析。
  if (response.status === 204) return undefined as T
  // 响应体解析不了时（比如中间的代理报错），退回一个通用错误，而不是在解析处崩掉。
  const body = (await response.json().catch(() => null)) as ErrorBody | T | null
  if (!response.ok) {
    const error = (body ?? {
      code: 'unknown_error',
      message: `请求失败（${response.status}）`,
      details: {},
    }) as ErrorBody
    const failure = new ApiError(response.status, error)
    for (const listener of apiErrorListeners) listener(failure)
    throw failure
  }
  return body as T
}

export function apiGet<T>(path: string): Promise<T> {
  return apiRequest<T>(path)
}

export function apiPatch<T>(path: string, body: unknown): Promise<T> {
  return apiRequest<T>(path, { method: 'PATCH', body: JSON.stringify(body) })
}

export * from './tasks'
export * from './task-view'
export * from './task-explain'
export * from './inference-params'
export * from './character-steps'
export * from './character-slots'
export * from './model-view'
export * from './voice-mark'
export * from './model-table'
export * from './import-dialog'
export * from './dataset-version'
export * from './dubbing-areas'
export * from './settings-blocks'
export * from './compute-hint'
export * from './compute-hint-view'
export * from './help-tip'
