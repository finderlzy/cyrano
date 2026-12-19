import { expect, test } from '@playwright/test'

// 设置页“计算环境”块的端到端：环境在计算容器里，页面只显示计算端报告的就绪情况，没就绪时拦下需要计算的操作。
// 后端的就绪与否由控制口改。这几个用例共用一个起初没就绪的后端，按顺序执行。
test.describe.configure({ mode: 'serial' })

const control = (action: 'heal' | 'break') =>
  fetch(`http://127.0.0.1:3102/${action}`).then((response) => response.text())

test('没就绪时，首页不跳走，顶栏提示点了去设置页；计算环境块显示地址、连接失败和原因，没有安装的东西', async ({ page }) => {
  await page.goto('/')
  await expect(page).not.toHaveURL(/\/settings$/)
  await page.getByTestId('environment-hint').click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByRole('heading', { name: '计算环境', exact: true })).toBeVisible()
  await expect(page.getByTestId('env-status')).toHaveText('没就绪')
  await expect(page.getByTestId('env-url')).toContainText('http://')
  // 计算端地址和连接状态合成一行，不再重复“现在用的是本机默认的地址”。
  await expect(page.getByTestId('compute-address')).toContainText('计算端：')
  await expect(page.getByTestId('compute-address')).not.toContainText('现在用的是')
  await expect(page.getByTestId('compute-address-edit')).toHaveText('修改')
  await expect(page.getByTestId('env-step-compute-status')).toHaveText('连不上')
  await expect(page.getByTestId('env-step-compute-error')).toContainText('连不上计算容器')
  await expect(page.getByTestId('env-gsv')).toHaveText('未启动')
  await expect(page.getByTestId('env-check')).toHaveText('重新检测')
  // 安装、下载线路、代理、驱动、磁盘这些都没有了。
  for (const id of ['env-install', 'env-cancel', 'env-routes', 'env-proxy-input', 'env-driver', 'env-disk', 'env-log', 'env-clear-cache']) {
    await expect(page.getByTestId(id)).toHaveCount(0)
  }
})

test('没就绪时，别的页面的写操作被拦下，并把用户引回设置页', async ({ page }) => {
  await page.goto('/demo')
  await page.getByTestId('demo-new-note').fill('不该写进去')
  await page.getByTestId('demo-add').click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByTestId('env-status')).toHaveText('没就绪')
  // 只读查询不受影响。
  expect((await page.request.get('/api/demo/notes')).status()).toBe(200)
  const write = await page.request.post('/api/demo/notes', { data: { text: 'x' } })
  expect(write.status()).toBe(409)
  const body = await write.json()
  expect(body.code).toBe('environment_not_ready')
  expect(body.message).toBe('计算容器没有就绪')
})

test('计算容器好了以后点“重新检测”，页面变成就绪', async ({ page }) => {
  await control('heal')
  await page.goto('/settings')
  await page.getByTestId('env-check').click()
  await expect(page.getByTestId('env-status')).toHaveText('就绪')
  await expect(page.getByTestId('env-step-compute-status')).toHaveText('已连接')
  // 清洗、GSV、RVC 三份环境各自显示就绪情况。这套后端不连计算容器，所以它们没有报告，显示未就绪和原因。
  for (const name of ['cleaning', 'gsv', 'rvc']) {
    await expect(page.getByTestId(`env-ready-${name}`)).toHaveAttribute('data-available', 'false')
    await expect(page.getByTestId(`env-ready-${name}`)).toContainText('未就绪：计算容器没有就绪')
  }
  await expect(page.getByTestId('env-ready-notice')).toBeVisible()
  await expect(page.getByTestId('env-step-compute-error')).toHaveCount(0)
})

test('就绪后别的页面可以正常使用', async ({ page }) => {
  await page.goto('/demo')
  await page.getByTestId('demo-new-note').fill('环境就绪后写入')
  await page.getByTestId('demo-add').click()
  await expect(page.getByTestId('demo-note-list')).toContainText('环境就绪后写入')
  await expect(page).toHaveURL(/\/demo$/)
})

test('计算容器又不行了，重新检测后页面显示没就绪和新的原因', async ({ page }) => {
  await control('break')
  await page.goto('/settings')
  await page.getByTestId('env-check').click()
  await expect(page.getByTestId('env-status')).toHaveText('没就绪')
  await expect(page.getByTestId('env-step-compute-error')).toContainText('GSV 环境不可用')
})

test('没就绪时页面自己等着：计算容器好了，不点按钮页面也变成就绪', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByTestId('env-status')).toHaveText('没就绪')
  await control('heal')
  // 后端那一侧要再检测一次才知道好了，页面只是定时读状态：点一次别的接口触发不了检测，所以这里用接口检测，页面靠轮询看到。
  await page.request.post('/api/environment/check')
  await expect(page.getByTestId('env-status')).toHaveText('就绪', { timeout: 10_000 })
})
