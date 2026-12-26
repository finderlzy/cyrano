// 顶栏右侧的任务入口：平时只显示“运行中几个、排队几个”，点开是浮层，
// 列出所有任务的进度、出错原因，可以取消、重试、看日志，点“属于”的名字跳回它所属的角色或配音工程。
// 失败只在没点开看过时标红；看过之后收起数字，出现新的失败再标。
// 以后小人放在这里，由它说出现在做到哪了，这一版先只显示数字。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Context } from 'cordis'
import type { Task } from '@cyrano/shared'
import {
  fetchTaskSummary,
  markFailedSeen,
  sortTasksForPopover,
  taskEntryLabel,
  unseenFailedIds,
  useTaskList,
  type TaskCounts,
  type TaskOwner,
} from '@cyrano/client-util'
import { TaskCard } from './TaskCard'

// 多久重新读一次列表：别的页面或别的标签页新发起的任务，靠它才看得到。
const RELOAD_MS = 3000
const ACTIVE_QUERY = 'status=queued,running,failed&size=50'
const ALL_QUERY = 'size=50'

// 失败任务“看过”的记录只存在这台浏览器里：点开浮层就算看过，之后不再标红，出现新的失败再标。
const SEEN_KEY = 'cyrano.task.failed-seen'

function readSeen(): Set<number> {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]')
    return new Set(Array.isArray(raw) ? raw.filter((id): id is number => Number.isSafeInteger(id) && id > 0) : [])
  } catch {
    return new Set()
  }
}

function writeSeen(seen: ReadonlySet<number>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seen]))
  } catch {
    // 存不了（隐私模式、配额满了）就只影响这次的提醒，其他照常。
  }
}

export function TaskIndicator({ ctx }: { ctx: Context }) {
  const [open, setOpen] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [seen, setSeen] = useState<ReadonlySet<number>>(readSeen)
  const { tasks, reload: reloadList, error } = useTaskList(showAll ? ALL_QUERY : ACTIVE_QUERY)
  // 计数由后端按全部任务数给出；列表只有一页，从里面数会少。
  const [counts, setCounts] = useState<TaskCounts>({ running: 0, queued: 0, failed: 0 })
  const box = useRef<HTMLDivElement>(null)

  const reload = useCallback(async () => {
    await Promise.all([
      reloadList(),
      fetchTaskSummary().then(setCounts, () => undefined),
    ])
  }, [reloadList])

  useEffect(() => {
    void fetchTaskSummary().then(setCounts, () => undefined)
  }, [])

  // 浮层开着时新冒出来的失败任务也已经在眼前，一并记成看过。
  useEffect(() => {
    if (!open) return
    setSeen((old) => {
      const next = markFailedSeen(old, tasks)
      if (next !== old) writeSeen(next)
      return next
    })
  }, [open, tasks])

  useEffect(() => {
    const timer = setInterval(() => void reload(), RELOAD_MS)
    return () => clearInterval(timer)
  }, [reload])

  // 点浮层外面、按 Esc 都收起。
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const sorted = sortTasksForPopover(tasks)
  const unseen = unseenFailedIds(tasks, seen)
  const label = counts.running || counts.queued ? taskEntryLabel(counts) : counts.failed ? (unseen.length ? `出错 ${unseen.length}` : '任务') : '没有任务'

  const remember = () => {
    setSeen((old) => {
      const next = markFailedSeen(old, tasks)
      if (next !== old) writeSeen(next)
      return next
    })
  }

  return (
    <div className="task-entry-box" ref={box}>
      <button
        type="button"
        className={open ? 'task-entry task-entry-open' : 'task-entry'}
        data-testid="task-entry"
        aria-expanded={open}
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next) remember()
          void reload()
        }}
      >
        {counts.running ? <span className="task-dot" /> : null}
        {unseen.length ? <span className="task-dot task-dot-error" data-testid="task-entry-failed" /> : null}
        <span data-testid="task-entry-label">{label}</span>
      </button>

      {open ? (
        <div className="task-popover" data-testid="task-popover">
          <div className="task-popover-head">
            <strong>任务</strong>
            <span className="muted small" data-testid="task-popover-summary">
              运行中 {counts.running} · 排队 {counts.queued} · 出错 {counts.failed}
            </span>
          </div>
          <label className="small task-popover-filter">
            <input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} data-testid="task-show-all" />
            显示已结束的
          </label>
          {error ? <div className="notice notice-error">{error}</div> : null}
          <div className="task-popover-list" data-testid="task-list">
            {!sorted.length ? <p className="muted task-popover-empty">没有任务。</p> : null}
            {sorted.map((task) => (
              <PopoverTask key={task.id} ctx={ctx} task={task} close={() => setOpen(false)} />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

// 所属者的名字表缓存几秒：浮层里每个任务都要查，不能各发一次请求。
const nameCache = new WeakMap<TaskOwner, { at: number; names: Promise<Map<number, string>> }>()
const NAME_TTL_MS = 5000

function namesOf(owner: TaskOwner): Promise<Map<number, string>> {
  const cached = nameCache.get(owner)
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.names
  const names = owner.names()
  nameCache.set(owner, { at: Date.now(), names })
  // 读失败的不留着，下次重新读。
  names.catch(() => nameCache.delete(owner))
  return names
}

// 浮层里的一个任务：任务卡片，加上“属于 谁”的跳转。
function PopoverTask({ ctx, task, close }: { ctx: Context; task: Task; close: () => void }) {
  const owner = task.belongsTo ? ctx.ui.taskOwner(task.belongsTo.type) : undefined
  const [name, setName] = useState<string | null>(null)
  const belongsId = task.belongsTo?.id ?? null

  const resolve = useCallback(async () => {
    if (!owner || belongsId === null) return
    try {
      setName((await namesOf(owner)).get(belongsId) ?? null)
    } catch {
      // 所属者的插件关着或读不到，就只写类别和编号。
    }
  }, [owner, belongsId])
  useEffect(() => {
    void resolve()
  }, [resolve])

  const subtitle =
    owner && belongsId !== null ? (
      <>
        属于{' '}
        <a
          href={owner.path(belongsId)}
          className="task-owner-link"
          data-testid={`task-owner-${task.id}`}
          onClick={(event) => {
            event.preventDefault()
            ctx.shell.navigate(owner.path(belongsId))
            close()
          }}
        >
          {name ?? `${owner.label} #${belongsId}`}
        </a>
      </>
    ) : null

  return <TaskCard task={task} subtitle={subtitle} />
}
