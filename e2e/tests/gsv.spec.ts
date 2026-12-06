import { expect, test } from '@playwright/test'

// GSV 适配的端到端，对应首版方案第 5 节“GSV 适配”的完成标准：宿主能拉起和停止 GSV，不留下残余进程。
// GSV 没有面向前端的接口：拉起由控制口代为触发（之后由推理触发），状态在环境页上看，开关在插件页上做。
// 运行环境里的 python 是替身，真实 GSV 的验证见 e2e/gsv-real.ts。
test.describe.configure({ mode: 'serial' })

const control = async (action: 'start' | 'processes') => {
  const response = await fetch(`http://127.0.0.1:3104/${action}`)
  return response.json()
}

async function expectNoProcesses(): Promise<void> {
  await expect.poll(async () => (await control('processes')).length, { timeout: 10_000 }).toBe(0)
}

test('没有用到时 GSV 不启动，设置页显示未启动；计算端地址和三份环境的就绪情况照实显示', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByTestId('env-gsv')).toHaveText('未启动')
  await expect(page.getByTestId('env-url')).toContainText('http://127.0.0.1')
  await expect(page.getByTestId('env-step-compute-status')).toHaveText('已连接')
  for (const name of ['cleaning', 'gsv', 'rvc']) {
    await expect(page.getByTestId(`env-ready-${name}`)).toHaveAttribute('data-available', 'true')
    await expect(page.getByTestId(`env-ready-${name}`)).toContainText('就绪')
  }
  expect(await control('processes')).toEqual([])
})

test('拉起 GSV 后设置页显示运行中和已加载的模型；在设置页关掉 GSV 适配后进程不留，回到未启动', async ({ page }) => {
  expect(await control('start')).toEqual({ status: 'running', model: '示例模型' })
  expect((await control('processes')).length).toBeGreaterThan(0)

  await page.goto('/settings')
  await expect(page.getByTestId('env-gsv')).toHaveText('运行中，已加载 示例模型')

  // 插件开关和环境状态在同一页（设置页）。
  await expect(page.getByTestId('plugin-row-gsv')).toContainText('运行中')
  await page.getByTestId('plugin-toggle-gsv').click()
  // GSV 模型插件依赖 GSV 适配，所以关它之前会先列出它让用户确认。
  await expect(page.getByTestId('confirm-dialog')).toContainText('GSV 模型')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-gsv')).toContainText('已关闭')
  await expectNoProcesses()

  await page.reload()
  await expect(page.getByTestId('env-gsv')).toHaveText('未启动')
})

test('重新打开 GSV 适配后能再次拉起', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-gsv').click()
  await expect(page.getByTestId('plugin-row-gsv')).toContainText('运行中')

  expect(await control('start')).toEqual({ status: 'running', model: '示例模型' })
  await page.reload()
  await expect(page.getByTestId('env-gsv')).toHaveText('运行中，已加载 示例模型')
})

test('关掉计算端插件时先列出连带停下的 GSV 适配，确认后 GSV 进程不留', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-compute').click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('GSV 适配')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-compute')).toContainText('已关闭')
  await expect(page.getByTestId('plugin-row-gsv')).toContainText('已关闭')
  await expectNoProcesses()

  // 恢复原样。
  await page.getByTestId('plugin-toggle-compute').click()
  await expect(page.getByTestId('plugin-row-compute')).toContainText('运行中')
  await page.getByTestId('plugin-toggle-gsv').click()
  await expect(page.getByTestId('plugin-row-gsv')).toContainText('运行中')
})
