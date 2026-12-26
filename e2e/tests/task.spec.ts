import { expect, test, type Page } from '@playwright/test'

// 任务队列的端到端，对应首版方案第 5 节“任务队列”的完成标准：
// 任务持久化，重启不丢；显卡互斥；插件关闭时它的任务被取消。
// 没有单独的任务页：任务显示在顶栏右侧的任务入口和浮层里，进度靠公共的轮询自己刷新，
// 测试不手动刷新页面（除非宿主重启过，验证“进入页面先读列表”）。
// 任务类型是只在测试里存在的探针，经它的接口发起（这一步页面上没有入口）；
// 控制口只做页面做不了的事：强杀、重启宿主，查看留下了哪些探针进程。
// GSV 是替身，每一步跑的是真的 Python 子进程；真实 GSV 和显卡上的验证见 e2e/task-real.ts。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3107}`
const CONTROL = 'http://127.0.0.1:3108'
const control = async (path: string) => (await fetch(`${CONTROL}${path}`)).json()

interface Step {
  id: string
  name: string
  seconds: number
  fail?: 'once' | 'always'
}

async function enqueue(steps: Step[], belongsTo?: { type: string; id: number }): Promise<number> {
  const response = await fetch(`${BACKEND}/api/task-probe/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ steps, belongsTo }),
  })
  expect(response.status).toBe(202)
  return ((await response.json()) as { id: number }).id
}

const two = (seconds: number, extra: Partial<Step> = {}): Step[] => [
  { id: 'a', name: '准备', seconds: 0.3 },
  { id: 'b', name: '干活', seconds, ...extra },
]

const status = (page: Page, id: number) => page.getByTestId(`task-status-${id}`)

// 打开顶栏的任务浮层；已经开着就不再点（再点会收起）。
async function openTasks(page: Page) {
  if (!(await page.getByTestId('task-popover').isVisible())) await page.getByTestId('task-entry').click()
  await expect(page.getByTestId('task-popover')).toBeVisible()
}

test('没有单独的任务页，导航里没有任务；顶栏入口一开始写“没有任务”，浮层是空的', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/dubbings$/)
  await expect(page.locator('.nav .nav-link')).toHaveText(['配音', '角色', '设置'])
  await expect(page.getByTestId('nav-task')).toHaveCount(0)
  await expect(page.getByTestId('task-entry-label')).toHaveText('没有任务')
  await openTasks(page)
  await expect(page.getByTestId('task-list')).toContainText('没有任务')
  // 原来的任务页地址不再存在，退回导航第一项。
  await page.goto('/tasks')
  await expect(page).toHaveURL(/\/dubbings$/)
})

test('显卡互斥：一次只跑一个，后面的排队；入口数字和浮层里的进度随轮询自己刷新；取消运行中的，下一个接着跑', async ({ page }) => {
  const first = await enqueue(two(30))
  const second = await enqueue(two(0.5))
  await page.goto('/characters')
  await expect(page.getByTestId('task-entry-label')).toHaveText('运行中 1 · 排队 1')
  await openTasks(page)

  // 第一个跑到第二步，进度条在动；第二个在排队，前面还有一个。
  await expect(page.getByTestId(`task-step-${first}-a`)).toHaveAttribute('data-status', 'done')
  await expect(page.getByTestId(`task-step-${first}-b`)).toHaveAttribute('data-status', 'running')
  await expect(status(page, first)).toHaveText('运行中')
  await expect(page.getByTestId(`task-percent-${first}`)).toContainText('%')
  await expect(status(page, second)).toHaveText('排队中')
  await expect(page.getByTestId(`task-position-${second}`)).toHaveText('前面还有 1 个任务')
  await expect.poll(() => control('/processes')).toHaveLength(1)

  await page.getByTestId(`task-cancel-${first}`).click()
  // 取消后它不在“运行中、排队中、出错”之列，入口数字随之变化；第二个自己变成运行中再结束。
  await expect(page.getByTestId('task-entry-label')).toHaveText('没有任务', { timeout: 15_000 })
  await page.getByTestId('task-show-all').check()
  await expect(status(page, first)).toHaveText('已取消')
  await expect(page.getByTestId(`task-step-${first}-b`)).toHaveAttribute('data-status', 'pending')
  await expect(status(page, second)).toHaveText('成功')
  await expect(page.getByTestId(`task-step-${second}-b`)).toHaveAttribute('data-status', 'done')
  await expect.poll(() => control('/processes')).toHaveLength(0)
})

test('失败后在浮层里重试：入口提示出错，从失败的那步接着做，已完成的不重做；日志能看', async ({ page }) => {
  const id = await enqueue(two(0.3, { fail: 'once' }))
  await page.goto('/characters')
  await expect(page.getByTestId('task-entry-label')).toHaveText('出错 1', { timeout: 15_000 })
  await expect(page.getByTestId('task-entry-failed')).toBeVisible()
  await openTasks(page)
  // 点开看过之后不再标红，数字也收起来。
  await expect(page.getByTestId('task-entry-failed')).toHaveCount(0)
  await expect(page.getByTestId('task-entry-label')).toHaveText('任务')
  await expect(status(page, id)).toHaveText('失败')
  // 认不出原因的错误：写“出了未知错误”，给看日志和重试，不直接贴异常原文。
  await expect(page.getByTestId(`task-error-${id}`)).toContainText('干活出了未知错误')
  await expect(page.getByTestId(`task-error-next-${id}`)).toContainText('看日志')
  await expect(page.getByTestId(`task-error-${id}`)).not.toContainText('脚本运行失败')
  await expect(page.getByTestId(`task-step-${id}-a`)).toHaveAttribute('data-status', 'done')
  await expect(page.getByTestId(`task-step-${id}-b`)).toHaveAttribute('data-status', 'failed')

  // 失败的任务可以直接看日志，原文在日志里。
  await page.getByTestId(`task-log-toggle-${id}`).click()
  await expect(page.getByTestId(`task-log-${id}`)).toContainText('probe failing on purpose')

  await page.getByTestId(`task-retry-${id}`).click()
  await page.getByTestId('task-show-all').check()
  await expect(status(page, id)).toHaveText('成功', { timeout: 15_000 })
  await expect(page.getByTestId(`task-error-${id}`)).toHaveCount(0)
  const state = (await (await fetch(`${BACKEND}/api/task-probe/state`)).json()) as { runs: string[] }
  expect(state.runs.filter((run) => run.startsWith(`${id}:`))).toEqual([`${id}:a`, `${id}:b`, `${id}:b`])
})

test('任务属于哪个角色：浮层里写着角色名，点它跳回角色页并选中这个角色', async ({ page }) => {
  const created = await fetch(`${BACKEND}/api/characters`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '伊吕波', language: 'ja' }),
  })
  expect(created.status).toBe(201)
  const character = (await created.json()) as { id: number }
  const other = await (
    await fetch(`${BACKEND}/api/characters`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '另一个角色', language: 'zh' }),
    })
  ).json()
  expect(other.id).not.toBe(character.id)

  const id = await enqueue(two(30), { type: 'character', id: character.id })
  await page.goto('/settings')
  await openTasks(page)
  await expect(page.getByTestId(`task-owner-${id}`)).toHaveText('伊吕波')
  await page.getByTestId(`task-owner-${id}`).click()
  await expect(page).toHaveURL(new RegExp(`/characters\\?id=${character.id}$`))
  await expect(page.getByTestId('task-popover')).toHaveCount(0)
  await expect(page.getByTestId('character-title')).toHaveText('伊吕波')
  await expect(page.getByTestId('character-language-tag')).toContainText('日语')

  await openTasks(page)
  await page.getByTestId(`task-cancel-${id}`).click()
  await expect(page.getByTestId('task-entry-label')).toHaveText('没有任务', { timeout: 15_000 })
})

for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
  test(`宿主重启（${signal === 'SIGKILL' ? '被强杀' : '正常退出'}）后任务不丢：运行中的记为中断，排队中的接着跑`, async ({ page }) => {
    const running = await enqueue(two(30))
    const queued = await enqueue(two(0.3))
    await page.goto('/characters')
    await openTasks(page)
    await expect(page.getByTestId(`task-step-${running}-b`)).toHaveAttribute('data-status', 'running')
    await expect(status(page, queued)).toHaveText('排队中')

    const { leftover } = await control(`/restart?signal=${signal}`)
    expect(leftover).toEqual([])

    // 重新进入页面：先读一次列表，有没结束的任务就接着轮询。
    await page.reload()
    await openTasks(page)
    await expect(status(page, running)).toHaveText('失败')
    await expect(page.getByTestId(`task-error-${running}`)).toContainText('后端重启')
    await expect(page.getByTestId(`task-step-${running}-a`)).toHaveAttribute('data-status', 'done')
    await page.getByTestId('task-show-all').check()
    await expect(status(page, queued)).toHaveText('成功', { timeout: 15_000 })

    // 中断的任务可以重试，从第二步接着做；这里看到它重新跑起来就取消，不等它跑完。
    await page.getByTestId(`task-retry-${running}`).click()
    await expect(page.getByTestId(`task-step-${running}-b`)).toHaveAttribute('data-status', 'running')
    await expect(page.getByTestId(`task-step-${running}-a`)).toHaveAttribute('data-status', 'done')
    await page.getByTestId(`task-cancel-${running}`).click()
    await expect(status(page, running)).toHaveText('已取消')
  })
}

test('在设置页关掉任务所属的插件：它排队中和运行中的任务都被取消，进程不留', async ({ page }) => {
  const running = await enqueue(two(30))
  const queued = await enqueue(two(0.3))
  await page.goto('/characters')
  await openTasks(page)
  await expect(page.getByTestId(`task-step-${running}-b`)).toHaveAttribute('data-status', 'running')

  await page.getByTestId('nav-settings').click()
  await page.getByTestId('plugin-toggle-task-probe').click()
  await expect(page.getByTestId('plugin-row-task-probe')).toContainText('已关闭')
  await expect.poll(() => control('/processes')).toHaveLength(0)

  await openTasks(page)
  await page.getByTestId('task-show-all').check()
  await expect(status(page, running)).toHaveText('已取消')
  await expect(status(page, queued)).toHaveText('已取消')
  // 所属插件关着，重试被拒绝，浮层里给出原因。
  await page.getByTestId(`task-retry-${queued}`).click()
  await expect(page.getByTestId(`task-action-error-${queued}`)).toContainText('没有启用')

  // 开回来之后就能重试。
  await page.getByTestId('plugin-toggle-task-probe').click()
  await expect(page.getByTestId('plugin-row-task-probe')).toContainText('运行中')
  await openTasks(page)
  await page.getByTestId(`task-retry-${queued}`).click()
  await expect(status(page, queued)).toHaveText('成功', { timeout: 15_000 })
})

test('任务插件关掉，顶栏入口随之消失；开回来又出现', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByTestId('task-entry')).toBeVisible()
  await page.getByTestId('plugin-toggle-task').click()
  // 探针等依赖任务队列的插件会一起停下，先列出再确认。
  await expect(page.getByTestId('confirm-dialog')).toContainText('任务探针')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-task')).toContainText('已关闭')
  await expect(page.getByTestId('task-entry')).toHaveCount(0)

  await page.getByTestId('plugin-toggle-task').click()
  await expect(page.getByTestId('plugin-row-task')).toContainText('运行中')
  await expect(page.getByTestId('task-entry')).toBeVisible()
  await page.getByTestId('plugin-toggle-task-probe').click()
  await expect(page.getByTestId('plugin-row-task-probe')).toContainText('运行中')
})

test('轮询：只在有没结束的任务时逐个读任务；全都结束了就停；入口自己隔几秒读一次列表', async ({ page }) => {
  const reads: string[] = []
  const lists: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (/\/api\/tasks\/\d+$/.test(path)) reads.push(request.url())
    if (path === '/api/tasks') lists.push(request.url())
  })

  // 没有没结束的：只读列表，不逐个轮询。
  await page.goto('/characters')
  await expect(page.getByTestId('task-entry-label')).toBeVisible()
  await page.waitForTimeout(4500)
  expect(reads).toEqual([])
  expect(lists.length).toBeGreaterThan(1)

  // 别处新发起的任务，入口过几秒自己看到；有在跑的就逐个轮询。
  const running = await enqueue(two(30))
  await expect(page.getByTestId('task-entry-label')).toHaveText('运行中 1 · 排队 0', { timeout: 10_000 })
  await expect.poll(() => reads.length, { timeout: 5000 }).toBeGreaterThan(1)

  // 取消之后就不再逐个读。
  await fetch(`${BACKEND}/api/tasks/${running}/cancel`, { method: 'POST' })
  await expect(page.getByTestId('task-entry-label')).toHaveText('没有任务', { timeout: 10_000 })
  await page.waitForTimeout(500)
  const left = reads.length
  await page.waitForTimeout(4000)
  expect(reads.length).toBe(left)
})

// ---- 里程碑 10：进度、错误与日志 ----
test('运行中的任务显示完成比例和剩余时间；日志实时滚动：停在底部就跟着滚，往上翻了就不自动跳到底', async ({ page }) => {
  test.setTimeout(120_000)
  const id = await enqueue([{ id: 'a', name: '慢活', seconds: 60 }])
  await page.goto('/characters')
  await openTasks(page)
  // 长操作：写出完成比例；剩余时间由后端估，报进度满 20 秒、数据够了才给。
  await expect(page.getByTestId(`task-percent-${id}`)).toContainText('%')
  await expect(page.getByTestId(`task-remaining-${id}`)).toContainText('约剩', { timeout: 40_000 })

  await page.getByTestId(`task-log-toggle-${id}`).click()
  const log = page.getByTestId(`task-log-${id}`)
  const lineCount = async () => (await log.innerText()).split('\n').length
  // 日志撑到超过一屏，且停在底部时跟着滚。
  await expect.poll(() => log.evaluate((element) => element.scrollHeight > element.clientHeight + 40), { timeout: 15_000 }).toBe(true)
  await expect
    .poll(() => log.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight))
    .toBeLessThanOrEqual(24)

  // 往上翻到顶：日志还在增加，但不再自动跳到底。
  await log.evaluate((element) => {
    element.scrollTop = 0
  })
  const before = await lineCount()
  await expect.poll(lineCount, { timeout: 8_000 }).toBeGreaterThan(before)
  expect(await log.evaluate((element) => element.scrollTop)).toBeLessThanOrEqual(1)

  await page.getByTestId(`task-cancel-${id}`).click()
  await expect(status(page, id)).toHaveText('已取消')
})
