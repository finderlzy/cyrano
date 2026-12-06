// 角色页端到端测试共用的操作：选角色、展开某一步、读当前选中的角色编号。
import { expect, type Page } from '@playwright/test'

/** 选中名字对得上的角色。 */
export async function selectCharacter(page: Page, name: string) {
  await page.locator('[data-testid^="character-item-"]', { hasText: name }).first().click()
  await expect(page.getByTestId('character-title')).toHaveText(name)
}

/** 当前选中的角色编号。 */
export async function selectedCharacterId(page: Page): Promise<number> {
  const testid = await page.locator('[data-testid^="character-item-"].pick-active').getAttribute('data-testid')
  return Number(testid!.replace('character-item-', ''))
}

/** 展开某一步（已经展开就不动）。 */
export async function openStep(page: Page, id: 'material' | 'clean' | 'model' | 'reference') {
  const step = page.getByTestId(`step-${id}`)
  await expect(step).toBeVisible()
  if ((await step.getAttribute('data-expanded')) !== 'true') await page.getByTestId(`step-toggle-${id}`).click()
  await expect(step).toHaveAttribute('data-expanded', 'true')
}

/** 收起某一步（已经收起就不动）。 */
export async function closeStep(page: Page, id: 'material' | 'clean' | 'model' | 'reference') {
  const step = page.getByTestId(`step-${id}`)
  if ((await step.getAttribute('data-expanded')) === 'true') await page.getByTestId(`step-toggle-${id}`).click()
  await expect(step).toHaveAttribute('data-expanded', 'false')
}

/** 新建角色：空状态里和有角色时的“新建”按钮不同，点页面上现有的那个，再在对话框里填。 */
export async function createCharacter(page: Page, name: string, language: '中文' | '日语' = '中文') {
  await page.locator('[data-testid="character-new"], [data-testid="character-empty-new"]').first().click()
  await page.getByTestId('character-new-name').fill(name)
  await page.getByTestId('character-new-language').selectOption({ label: language })
  await page.getByTestId('character-create').click()
  await expect(page.getByTestId('character-title')).toHaveText(name)
}

/**
 * 把设置页里被关掉的插件都开回来。依赖别的插件的要等被依赖的先开（开不了的留着，下一遍再来），所以多扫几遍，
 * 最后确认一个都没留。
 */
export async function restorePlugins(page: Page) {
  await page.goto('/settings')
  await expect(page.locator('[data-testid^="plugin-row-"]').first()).toBeVisible()
  const rows = page.locator('[data-testid^="plugin-row-"]')
  for (let pass = 0; pass < 6; pass += 1) {
    const count = await rows.count()
    for (let index = 0; index < count; index += 1) {
      const row = rows.nth(index)
      if (!(await row.textContent())?.includes('已关闭')) continue
      // 先等响应再点：点完再等，响应可能已经过去了。开成了，或者被依赖的还没开、这一遍开不了。
      await Promise.all([
        page.waitForResponse((response) => response.url().includes('/api/plugins/') && response.request().method() === 'PATCH'),
        row.locator('[data-testid^="plugin-toggle-"]').click(),
      ])
    }
    await page.waitForTimeout(100)
    const texts = await rows.allTextContents()
    if (!texts.some((text) => text.includes('已关闭'))) return
  }
  const texts = await rows.allTextContents()
  expect(texts.filter((text) => text.includes('已关闭'))).toEqual([])
}
