import { expect, test } from '@playwright/test'

test('前后端联调：外壳只有角色、配音、设置三项导航，首页进角色页；示例页面不在导航里，按地址仍可打开', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/characters$/)

  await expect(page.getByRole('button', { name: 'Cyrano' })).toBeVisible()
  await expect(page.locator('.nav .nav-link')).toHaveText(['角色', '配音', '设置'])
  for (const id of ['demo', 'plugin-manager', 'environment', 'task', 'training', 'gsv-model', 'rvc', 'inference']) {
    await expect(page.getByTestId(`nav-${id}`)).toHaveCount(0)
  }

  await page.getByTestId('nav-settings').click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByTestId('plugin-row-demo')).toBeVisible()

  await page.goto('/demo')
  await expect(page.getByRole('heading', { name: '示例插件' })).toBeVisible()
  await expect(page.getByTestId('demo-note-list')).toContainText('示例数据')
})

test('示例插件能在页面上开关，开关后接口和页面一起消失，数据保留', async ({ page }) => {
  await page.goto('/demo')
  await page.getByTestId('demo-new-note').fill('端到端记录')
  await page.getByTestId('demo-add').click()
  await expect(page.getByTestId('demo-note-list')).toContainText('端到端记录')

  await page.getByTestId('nav-settings').click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByTestId('plugin-row-demo')).toContainText('运行中')
  await page.getByTestId('plugin-toggle-demo').click()

  await expect(page.getByTestId('plugin-row-demo')).toContainText('已关闭')
  // 示例页面的界面随插件一起消失：按地址打开会退回导航里的第一项。
  const disabled = await page.request.get('/api/demo/notes')
  expect(disabled.status()).toBe(409)
  expect(await disabled.json()).toMatchObject({
    code: 'plugin_disabled',
    details: { plugin: 'demo' },
  })

  await page.goto('/demo')
  await expect(page).toHaveURL(/\/characters$/)
  await expect(page.getByTestId('demo-note-list')).toHaveCount(0)

  await page.getByTestId('nav-settings').click()
  await page.getByTestId('plugin-toggle-demo').click()
  await expect(page.getByTestId('plugin-row-demo')).toContainText('运行中')

  const restored = await page.request.get('/api/demo/notes?size=100')
  expect(restored.status()).toBe(200)
  expect(await restored.json()).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ text: '端到端记录' })]),
  })

  await page.goto('/demo')
  await expect(page.getByTestId('demo-note-list')).toContainText('端到端记录')
})

test('设置页自己也是插件：关掉后导航里的设置和整页消失，开回来恢复', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-settings').click()
  await expect(page.getByTestId('nav-settings')).toHaveCount(0)
  // 当前页面没了，退到导航里的第一项。
  await expect(page).toHaveURL(/\/characters$/)
  await expect(page.locator('.nav .nav-link')).toHaveText(['角色', '配音'])
  // 没有界面能再开它：要开回来只能走接口或改配置文件。
  const reopened = await page.request.patch('/api/plugins/settings', { data: { enabled: true } })
  expect(reopened.status()).toBe(200)
  await page.reload()
  await expect(page.getByTestId('nav-settings')).toBeVisible()
})

test('设置页上的块各属于一个插件：关掉环境插件，计算环境块消失，插件块还在；开回来又有', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByTestId('settings-environment')).toBeVisible()
  await expect(page.getByTestId('settings-plugins')).toBeVisible()

  // 关掉环境插件时，用到它的插件会一起停下，先列出再确认。
  await page.getByTestId('plugin-toggle-environment').click()
  if (await page.getByTestId('confirm-dialog').isVisible()) await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-environment')).toContainText('已关闭')
  await expect(page.getByTestId('settings-environment')).toHaveCount(0)
  await expect(page.getByTestId('settings-plugins')).toBeVisible()
  await page.getByTestId('plugin-toggle-environment').click()
  await expect(page.getByTestId('settings-environment')).toBeVisible()
})

test('关闭基础插件会先列出连带影响，确认后依赖它的插件一起停下', async ({ page }) => {
  await page.goto('/demo')
  await page.getByTestId('demo-new-note').fill('连带关闭前的记录')
  await page.getByTestId('demo-add').click()
  await expect(page.getByTestId('demo-note-list')).toContainText('连带关闭前的记录')

  await page.getByTestId('nav-settings').click()
  await page.getByTestId('plugin-toggle-database').click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('示例插件')
  await page.getByTestId('confirm-disable').click()

  await expect(page.getByTestId('plugin-row-database')).toContainText('已关闭')
  await expect(page.getByTestId('plugin-row-demo')).toContainText('已关闭')

  const disabled = await page.request.get('/api/demo/notes')
  expect(disabled.status()).toBe(409)
  expect(await disabled.json()).toMatchObject({ code: 'plugin_disabled' })

  await page.getByTestId('plugin-toggle-database').click()
  await expect(page.getByTestId('plugin-row-database')).toContainText('运行中')
  await page.getByTestId('plugin-toggle-demo').click()
  await expect(page.getByTestId('plugin-row-demo')).toContainText('运行中')

  await page.goto('/demo')
  await expect(page.getByTestId('demo-note-list')).toContainText('连带关闭前的记录')
})
