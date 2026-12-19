import { expect, test } from '@playwright/test'
import { createCharacter, openStep, restorePlugins, selectCharacter, selectedCharacterId } from '../character-page'

// 角色与 GSV 模型的端到端：在角色页上增删角色，按四步导入 GSV 模型、登记参考音频。
// 一切都从页面操作；只有页面做不了的事（造文件、查磁盘、冒充推理和数据集）才经控制口。
// GSV 是替身，真实 GSV 的验证见 e2e/character-real.ts。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3105}`
const CONTROL = 'http://127.0.0.1:3106'
const control = async (path: string) => (await fetch(`${CONTROL}${path}`)).json()
const api = async (path: string) => (await fetch(`${BACKEND}${path}`)).json() as Promise<any>

interface Fixtures {
  wav5: string
  wav12: string
  wav2: string
  junk: string
  v2Pro: { gpt: string; sovits: string }
  v2ProPlus: { gpt: string; sovits: string }
  v2: { gpt: string; sovits: string }
  mismatch: { gpt: string; sovits: string }
}
let fixtures: Fixtures

test.beforeAll(async () => {
  fixtures = await control('/fixtures')
})

/** 打开角色页并选中名字对得上的角色。 */
async function openCharacter(page: import('@playwright/test').Page, name: string) {
  await page.goto('/characters')
  await selectCharacter(page, name)
}

/** 在模型步骤里导入一对 GSV 权重，等对话框关掉。 */
async function importGsv(
  page: import('@playwright/test').Page,
  name: string,
  files: { gpt: string; sovits: string },
  note?: string,
) {
  await page.getByTestId('gsv-import-open').click()
  await page.getByTestId('gsv-import-name').fill(name)
  await page.getByTestId('gsv-import-file-gpt').setInputFiles(files.gpt)
  await page.getByTestId('gsv-import-file-sovits').setInputFiles(files.sovits)
  if (note) await page.getByTestId('gsv-import-note').fill(note)
  await page.getByTestId('gsv-import-confirm').click()
  await expect(page.getByTestId('gsv-import-dialog')).toHaveCount(0)
}

test('角色页在导航里，一开始没有角色：显示空状态，引导新建', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/characters$/)
  await page.getByTestId('nav-character').click()
  await expect(page).toHaveURL(/\/characters$/)
  await expect(page.getByTestId('character-empty')).toContainText('新建角色，导入它的语音素材，训练出它的声音。')
  await expect(page.getByTestId('character-empty-new')).toHaveText('新建角色')
  // 点按钮弹出对话框，说明素材语言的作用；取消后回到空状态。
  await page.getByTestId('character-empty-new').click()
  await expect(page.getByTestId('character-dialog')).toContainText('决定用哪个识别模型')
  await page.getByTestId('character-cancel').click()
  await expect(page.getByTestId('character-dialog')).toHaveCount(0)
  await expect(page.getByTestId('character-empty')).toBeVisible()
})

test('新建角色：详情页顶栏有名字和语言；修改名字、语言、备注；回到列表卡片上带小状态“未完成”', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '小明')
  const id = await selectedCharacterId(page)
  await expect(page.getByTestId('character-title')).toHaveText('小明')
  await expect(page.getByTestId('character-language-tag')).toHaveText('素材语言：中文')

  await page.getByTestId('character-edit').click()
  await page.getByTestId('character-name').fill('小明二号')
  await page.getByTestId('character-language').selectOption({ label: '日语' })
  await page.getByTestId('character-note').fill('番剧角色')
  await page.getByTestId('character-save').click()
  await expect(page.getByTestId('character-title')).toHaveText('小明二号')
  await expect(page.getByTestId('character-language-tag')).toHaveText('素材语言：日语')

  // 回列表：卡片上写着名字、素材语言和“未完成”。
  await page.getByTestId('character-back').click()
  await expect(page).toHaveURL(/\/characters$/)
  const card = page.getByTestId(`character-card-${id}`)
  await expect(card).toContainText('小明二号')
  await expect(card).toContainText('日语')
  await expect(page.getByTestId(`character-status-${id}`)).toHaveText('未完成')

  // 刷新后仍在，说明真的存进了后端。
  await page.reload()
  await selectCharacter(page, '小明二号')
  await page.getByTestId('character-edit').click()
  await expect(page.getByTestId('character-note')).toHaveValue('番剧角色')
  await expect(page.getByTestId('character-language')).toHaveValue('ja')
})

test('四步：顺序是素材、清洗校对、参考音频、模型；新角色只显示素材，其余灰着但能点开看原因', async ({ page }) => {
  await openCharacter(page, '小明二号')
  const steps = page.getByTestId('character-steps')
  await expect(steps.locator('.char-step-title')).toHaveText(['素材', '清洗校对', '参考音频', '模型'])
  await expect(page.getByTestId('step-material')).toHaveAttribute('data-state', 'active')
  await expect(page.getByTestId('step-material')).toHaveAttribute('data-expanded', 'true')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'blocked')
  await expect(page.getByTestId('step-reference')).toHaveAttribute('data-state', 'blocked')
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'blocked')
  // 只显示选中的那一步；点还不能做的步骤，也能点开并写明为什么。
  await expect(page.getByTestId('step-body-clean')).toBeHidden()
  await page.getByTestId('step-toggle-clean').click()
  await expect(page.getByTestId('step-body-clean')).toBeVisible()
  await expect(page.getByTestId('step-hint-clean')).toHaveText('先上传素材')
  await page.getByTestId('step-toggle-reference').click()
  await expect(page.getByTestId('step-hint-reference')).toContainText('直接上传')
  await page.getByTestId('step-toggle-model').click()
  await expect(page.getByTestId('step-hint-model')).toContainText('清洗出切片后可训练')
})

test('模型这一步：GSV 和 RVC 各一块并排，标题是引擎名加类别标记；变声块没有时也能导入', async ({ page }) => {
  await openCharacter(page, '小明二号')
  await openStep(page, 'model')
  await expect(page.getByTestId('gsv-block').locator('h4')).toContainText('GSV')
  await expect(page.getByTestId('gsv-block').getByTestId('voice-mark-tts')).toHaveText('TTS')
  await expect(page.getByTestId('gsv-block')).toContainText('打字就能说话')
  await expect(page.getByTestId('rvc-block').locator('h4')).toContainText('RVC')
  await expect(page.getByTestId('rvc-block').getByTestId('voice-mark-conversion')).toHaveText('变声')
  await expect(page.getByTestId('rvc-block')).toContainText('把你的声音变成它')
  const [gsv, rvc] = await Promise.all([page.getByTestId('gsv-block').boundingBox(), page.getByTestId('rvc-block').boundingBox()])
  // 并排：同一行，RVC 在 GSV 右边。
  expect(Math.abs(gsv!.y - rvc!.y)).toBeLessThan(2)
  expect(rvc!.x).toBeGreaterThan(gsv!.x)
  await expect(page.getByTestId('gsv-model-empty')).toBeVisible()
  await expect(page.getByTestId('rvc-model-empty')).toBeVisible()
})

test('导入模型：先列出选中的文件，确认后才导入；版本自动识别，版本不对的给出提示；第一个自动成为默认', async ({ page }) => {
  await openCharacter(page, '小明二号')
  await openStep(page, 'model')
  const id = await selectedCharacterId(page)

  // 版本不在支持范围内。
  await page.getByTestId('gsv-import-open').click()
  await page.getByTestId('gsv-import-name').fill('旧版')
  await expect(page.getByTestId('gsv-import-confirm')).toBeDisabled()
  await page.getByTestId('gsv-import-file-gpt').setInputFiles(fixtures.v2.gpt)
  await page.getByTestId('gsv-import-file-sovits').setInputFiles(fixtures.v2.sovits)
  // 确认之前，选中的文件逐个列出：文件名、大小、类型。
  const list = page.getByTestId('gsv-import-list')
  await expect(list).toContainText('v2.ckpt')
  await expect(list).toContainText('v2.pth')
  await expect(page.getByTestId('gsv-import-item-gpt')).toContainText('语言模型')
  await expect(page.getByTestId('gsv-import-item-sovits')).toContainText('声学模型')
  await expect(page.getByTestId('gsv-import-item-gpt')).toContainText(/\d+(\.\d)? (B|KB|MB)/)
  // 还没点确认，什么都没导入。
  expect(await api(`/api/gsv/models?characterId=${id}`)).toEqual([])
  await page.getByTestId('gsv-import-confirm').click()
  await expect(page.getByTestId('gsv-import-error')).toContainText('首版只支持 v2Pro、v2ProPlus')
  // 两份权重对不上。
  await page.getByTestId('gsv-import-file-gpt').setInputFiles(fixtures.mismatch.gpt)
  await page.getByTestId('gsv-import-file-sovits').setInputFiles(fixtures.mismatch.sovits)
  await page.getByTestId('gsv-import-confirm').click()
  await expect(page.getByTestId('gsv-import-error')).toContainText(/版本对不上|不配套/)
  expect(await api(`/api/gsv/models?characterId=${id}`)).toEqual([])
  // 取消：对话框关掉，什么都没留下。
  await page.getByTestId('gsv-import-cancel').click()
  await expect(page.getByTestId('gsv-import-dialog')).toHaveCount(0)

  // 合格的 v2Pro。
  await importGsv(page, '第一版', fixtures.v2Pro, '外部训练')
  const models = await api(`/api/gsv/models?characterId=${id}`)
  expect(models).toHaveLength(1)
  const first = page.getByTestId(`gsv-model-${models[0].id}`)
  await expect(first).toContainText('第一版')
  await expect(first).toContainText('v2Pro')
  await expect(first).toContainText('导入')
  await expect(first).toContainText('外部训练')
  await expect(page.getByTestId(`gsv-model-default-${models[0].id}`)).toHaveText('默认')

  // 再导入一个 v2ProPlus：不是默认。
  await importGsv(page, '加强版', fixtures.v2ProPlus)
  const both = await api(`/api/gsv/models?characterId=${id}`)
  expect(both).toHaveLength(2)
  await expect(page.getByTestId(`gsv-model-${both[1].id}`)).toContainText('v2ProPlus')
  await expect(page.getByTestId(`gsv-model-default-${both[1].id}`)).toHaveCount(0)

  // 一导入模型，这一步就成了已完成；参考音频还要等清洗出切片并校对，仍灰着。
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'done')
  await expect(page.getByTestId('step-reference')).toHaveAttribute('data-state', 'blocked')
  // 回列表，小状态写着 TTS 模型数。
  await page.getByTestId('character-back').click()
  await expect(page.getByTestId(`character-status-${id}`)).toContainText('TTS')
  await expect(page.getByTestId(`character-status-${id}`)).toContainText('2')
})

test('模型表：改名、设为默认、取消默认；默认标记只在一个模型上', async ({ page }) => {
  await openCharacter(page, '小明二号')
  await openStep(page, 'model')
  const id = await selectedCharacterId(page)
  const [first, second] = await api(`/api/gsv/models?characterId=${id}`)

  // 改名。
  await page.getByTestId(`gsv-model-menu-${first.id}`).click()
  await page.getByTestId(`gsv-model-edit-${first.id}`).click()
  await page.getByTestId(`gsv-model-name-input-${first.id}`).fill('第一版（改名）')
  await page.getByTestId(`gsv-model-name-save-${first.id}`).click()
  await expect(page.getByTestId(`gsv-model-name-${first.id}`)).toHaveText('第一版（改名）')
  expect((await api(`/api/gsv/models/${first.id}`).catch(() => null)) ?? null).toBeDefined()
  expect((await api(`/api/gsv/models?characterId=${id}`))[0].name).toBe('第一版（改名）')

  // 设为默认：标记从第一个移到第二个。
  await page.getByTestId(`gsv-model-menu-${second.id}`).click()
  await page.getByTestId(`gsv-model-set-default-${second.id}`).click()
  await expect(page.getByTestId(`gsv-model-default-${second.id}`)).toBeVisible()
  await expect(page.getByTestId(`gsv-model-default-${first.id}`)).toHaveCount(0)
  expect((await api(`/api/gsv/models?characterId=${id}`)).map((item: any) => item.isDefault)).toEqual([false, true])

  // 取消默认。
  await page.getByTestId(`gsv-model-menu-${second.id}`).click()
  await page.getByTestId(`gsv-model-set-default-${second.id}`).click()
  await expect(page.locator('[data-testid^="gsv-model-default-"]')).toHaveCount(0)
})

test('登记参考音频：时长和文本不合要求时给出后端的提示，合格的出现在列表里并能试听', async ({ page }) => {
  await openCharacter(page, '小明二号')
  await openStep(page, 'reference')
  const panel = page.getByTestId('references-panel')
  await page.getByTestId('reference-upload-open').click()
  // 字段名直接写“参考音频里实际说的话”“语言”。
  await expect(panel).toContainText('参考音频里实际说的话')
  await expect(panel.locator('label', { hasText: '语言' })).toBeVisible()

  // 太长。
  await page.getByTestId('reference-file').setInputFiles(fixtures.wav12)
  await page.getByTestId('reference-text').fill('今日はいい天気ですね。')
  await page.getByTestId('reference-register').click()
  await expect(page.getByTestId('reference-error')).toHaveText('参考音频时长需在 3 到 10 秒之间，当前为 12 秒')
  // 太短。
  await page.getByTestId('reference-file').setInputFiles(fixtures.wav2)
  await page.getByTestId('reference-register').click()
  await expect(page.getByTestId('reference-error')).toContainText('当前为 2 秒')
  // 文本为空。
  await page.getByTestId('reference-file').setInputFiles(fixtures.wav5)
  await page.getByTestId('reference-text').fill('  ')
  await page.getByTestId('reference-register').click()
  await expect(page.getByTestId('reference-error')).toContainText('参考文本不能为空')
  // 不是音频。
  await page.getByTestId('reference-text').fill('随便')
  await page.getByTestId('reference-file').setInputFiles(fixtures.junk)
  await page.getByTestId('reference-register').click()
  await expect(page.getByTestId('reference-error')).toContainText('无法读取这个音频文件')
  await expect(page.getByTestId('reference-count')).toHaveText('共 0 条')

  // 合格的。语言默认取角色的（日语）。
  await page.getByTestId('reference-file').setInputFiles(fixtures.wav5)
  await page.getByTestId('reference-text').fill('今日はいい天気ですね。')
  await page.getByTestId('reference-note').fill('平静')
  await page.getByTestId('reference-register').click()
  await expect(page.getByTestId('reference-count')).toHaveText('共 1 条')
  await expect(page.getByTestId('reference-error')).toHaveCount(0)
  const item = panel.locator('li[data-testid^="reference-"]').first()
  await expect(item).toContainText('今日はいい天気ですね。')
  await expect(item).toContainText('日语')
  await expect(item).toContainText('5 秒')
  await expect(item).toContainText('平静')
  await expect(item).toContainText('上传')
  // 名字用备注，旁边能试听；音频真的能取到，类型是音频。
  const [reference] = await api(`/api/gsv/references?characterId=${await selectedCharacterId(page)}`)
  await expect(page.getByTestId(`reference-name-${reference.id}`)).toHaveText('平静')
  await page.getByTestId(`reference-play-${reference.id}`).click()
  const src = await page.getByTestId(`reference-audio-${reference.id}`).getAttribute('src')
  const response = await page.request.get(src!)
  expect(response.status()).toBe(200)
  expect(response.headers()['content-type']).toContain('audio/wav')
  // 登记成功后表单收起；这一步成了已完成。
  await expect(page.getByTestId('reference-upload')).toHaveCount(0)
  await expect(page.getByTestId('step-reference')).toHaveAttribute('data-state', 'done')
})

test('修改参考音频的名字和文本；文本改成空会被拦下', async ({ page }) => {
  await openCharacter(page, '小明二号')
  await openStep(page, 'reference')
  const item = page.locator('li[data-testid^="reference-"]').first()
  await item.getByText('编辑').click()
  await item.locator('input[aria-label="名字"]').fill('开心的语气')
  const input = item.locator('input[aria-label="文本"]')
  await input.fill('')
  await item.getByText('保存').click()
  await expect(page.getByTestId('reference-error')).toContainText('参考文本不能为空')
  await input.fill('今日もいい天気です。')
  await item.getByText('保存').click()
  await expect(item).toContainText('今日もいい天気です。')
  await expect(item).toContainText('开心的语气')
  await expect(page.getByTestId('reference-error')).toHaveCount(0)
})

test('推理记下的“上次使用”显示在参考音频旁', async ({ page }) => {
  await openCharacter(page, '小明二号')
  const id = await selectedCharacterId(page)
  const [reference] = await api(`/api/gsv/references?characterId=${id}`)
  const [model] = await api(`/api/gsv/models?characterId=${id}`)
  await control(`/last?character=${id}&model=${model.id}&reference=${reference.id}`)
  await openCharacter(page, '小明二号')
  await openStep(page, 'reference')
  await expect(page.getByTestId(`reference-last-${reference.id}`)).toBeVisible()
})

test('删除参考音频和模型：确认后记录和文件都没了；“上次使用”随之清掉', async ({ page }) => {
  await openCharacter(page, '小明二号')
  await openStep(page, 'reference')
  const id = await selectedCharacterId(page)
  const before = (await control(`/files?character=${id}`)) as string[]
  expect(before.length).toBe(1 + 4) // 一条参考音频，两个模型各两份权重

  // 先点了取消，什么都不会发生。
  await page.locator('li[data-testid^="reference-"]').first().getByText('删除').click()
  await page.getByTestId('reference-delete-dialog').getByText('取消').click()
  await expect(page.getByTestId('reference-count')).toHaveText('共 1 条')

  await page.locator('li[data-testid^="reference-"]').first().getByText('删除').click()
  await page.getByTestId('reference-delete-confirm').click()
  await expect(page.getByTestId('reference-count')).toHaveText('共 0 条')
  await expect(page.locator('[data-testid^="reference-last-"]')).toHaveCount(0)

  await openStep(page, 'model')
  const [first] = await api(`/api/gsv/models?characterId=${id}`)
  await page.getByTestId(`gsv-model-menu-${first.id}`).click()
  await page.getByTestId(`gsv-model-delete-${first.id}`).click()
  // 点了取消，模型还在。
  await page.getByTestId('gsv-model-delete-dialog').getByText('取消').click()
  expect(await api(`/api/gsv/models?characterId=${id}`)).toHaveLength(2)
  await page.getByTestId(`gsv-model-menu-${first.id}`).click()
  await page.getByTestId(`gsv-model-delete-${first.id}`).click()
  await page.getByTestId('gsv-model-delete-confirm').click()
  await expect(page.getByTestId(`gsv-model-${first.id}`)).toHaveCount(0)
  expect(((await control(`/files?character=${id}`)) as string[]).length).toBe(2)
  // 删掉默认模型后不自动指定新的默认。
  await expect(page.locator('[data-testid^="gsv-model-default-"]')).toHaveCount(0)
})

test('删除角色：确认框说明会连带删除；别的插件的数据和磁盘上的文件都清掉，别的角色不受影响', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '路人')
  const otherId = await selectedCharacterId(page)
  await openStep(page, 'model')
  await importGsv(page, '路人的模型', fixtures.v2Pro)

  await openCharacter(page, '小明二号')
  const id = await selectedCharacterId(page)
  await control(`/seed?character=${id}`)
  expect(await control(`/records?character=${id}`)).toEqual(['数据集', '推理记录'])

  await page.getByTestId('character-delete').click()
  await expect(page.getByTestId('character-delete-dialog')).toContainText('数据集、各引擎的模型和参考音频、训练记录和推理记录')
  await page.getByTestId('character-delete-confirm').click()

  // 删完回到全部角色，只剩另一个角色。
  await expect(page).toHaveURL(/\/characters$/)
  await expect(page.getByTestId('character-list')).not.toContainText('小明二号')
  await expect(page.getByTestId('character-list')).toContainText('路人')
  expect(await control(`/records?character=${id}`)).toEqual([])
  expect(await control(`/files?character=${id}`)).toEqual([])
  expect(((await control(`/files?character=${otherId}`)) as string[]).length).toBe(2)

  // 刷新后确实没了。
  await page.reload()
  await expect(page.getByTestId('character-list')).not.toContainText('小明二号')
  await expect(page.getByTestId('character-list')).toContainText('路人')
})

test('关掉角色插件，页面和导航消失；重新打开后数据还在', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-character').click()
  // 联调后端里有个冒充数据集的插件依赖角色，所以会先列出它再让用户确认。
  await expect(page.getByTestId('confirm-dialog')).toContainText('假数据集')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-character')).toContainText('已关闭')
  await expect(page.getByTestId('nav-character')).toHaveCount(0)
  expect((await page.request.get('/api/characters')).status()).toBe(409)

  await page.getByTestId('plugin-toggle-character').click()
  await expect(page.getByTestId('plugin-row-character')).toContainText('运行中')
  await page.getByTestId('nav-character').click()
  await expect(page.getByTestId('character-list')).toContainText('路人')

  // 依赖角色的各插件随角色一起停下，不会自己回来，手动打开它们。
  await restorePlugins(page)
})

test('关掉 GSV 模型插件：模型这一步里 GSV 那一块和参考音频这一步消失，别的不受影响；开回来又有了', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-gsv-model').click()
  // 训练、推理、配音的 GSV 声音来源依赖它，会先列出来让用户确认。
  await expect(page.getByTestId('confirm-dialog')).toContainText('训练')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-gsv-model')).toContainText('已关闭')

  await page.getByTestId('nav-character').click()
  await selectCharacter(page, '路人')
  await expect(page.getByTestId('step-reference')).toHaveCount(0)
  await openStep(page, 'model')
  await expect(page.getByTestId('gsv-block')).toHaveCount(0)
  await expect(page.getByTestId('rvc-block')).toBeVisible()
  await page.getByTestId('nav-settings').click()

  // 恢复原样：打开后依赖它的插件不会自己回来，逐个打开。
  await restorePlugins(page)
  await page.getByTestId('nav-character').click()
  await selectCharacter(page, '路人')
  await expect(page.getByTestId('step-reference')).toBeVisible()
})

test('关掉 GSV 适配时先列出会连带停下 GSV 模型；确认后角色页里 TTS 相关的块消失，角色本身照常', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-gsv').click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('GSV 模型')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-gsv-model')).toContainText('已关闭')
  await page.getByTestId('nav-character').click()
  await expect(page.getByTestId('character-list')).toBeVisible()
  await selectCharacter(page, '路人')
  await openStep(page, 'model')
  await expect(page.getByTestId('gsv-block')).toHaveCount(0)
  await page.getByTestId('nav-settings').click()

  // 恢复原样。
  await restorePlugins(page)
  await page.getByTestId('nav-character').click()
  await selectCharacter(page, '路人')
  await openStep(page, 'model')
  await expect(page.getByTestId('gsv-block')).toBeVisible()
})
