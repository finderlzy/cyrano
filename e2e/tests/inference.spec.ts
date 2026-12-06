import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { expectTransferredWeights } from '../transfer'
import { openStep, restorePlugins, selectCharacter } from '../character-page'

// 基础推理的端到端，对应首版方案第 5 节“基础推理”的完成标准，现在放在角色页“模型”里 GSV 那一块的试用区：
// 选参考音频能合成出声音；v2Pro 与 v2ProPlus 的模型都能用；关掉调参插件后按默认值合成。
// 推理相关的操作都在页面上做；角色、参考音频、模型经接口备好（那部分的页面在角色的端到端里测过）。
// 控制口只做页面做不了的事：造文件、取权重位置、在磁盘上删掉参考音频的文件、查推理音频目录。
// GSV 是替身，在计算容器里跑；合成出的“音频”里写着当时装着的权重（计算容器那一侧的路径）和发给 GSV 的请求，测试据此核对；
// 真实 GSV 的验证见 e2e/inference-real.ts。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3109}`
const CONTROL = 'http://127.0.0.1:3110'
const control = async (path: string) => (await fetch(`${CONTROL}${path}`)).json()

interface Fixtures {
  wav5: string
  wav6: string
  v2Pro: { gpt: string; sovits: string }
  v2ProPlus: { gpt: string; sovits: string }
  slow: { gpt: string; sovits: string }
}
let fixtures: Fixtures
let character: { id: number }
let refA: { id: number }
let refB: { id: number }
let pro: { id: number }
let plus: { id: number }

async function api(method: string, path: string, body?: unknown) {
  const isForm = body instanceof FormData
  const response = await fetch(`${BACKEND}${path}`, {
    method,
    headers: body === undefined || isForm ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any }
}

function form(fields: Record<string, string>, files: Record<string, string>) {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, path] of Object.entries(files)) data.append(key, new Blob([readFileSync(path)]), path.split('/').pop())
  return data
}

/** 取合成出的音频，解出替身写在里面的内容。 */
async function fakeAudio(id: number): Promise<{ gpt: string; sovits: string; request: Record<string, unknown> }> {
  const reply = await api('GET', `/api/gsv/inferences/${id}/audio`)
  expect(reply.status).toBe(200)
  return JSON.parse((reply.body as Buffer).subarray(4).toString())
}

/** 页面最近一次提交的推理记录；还没有就是 undefined。 */
async function latest(): Promise<{ id: number; taskId: number; params: Record<string, number> }> {
  return (await api('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0]
}

/** 打开角色页，选中小明，展开模型这一步。 */
async function openTrial(page: Page) {
  await page.goto('/characters')
  await selectCharacter(page, '小明')
  await openStep(page, 'model')
  await expect(page.getByTestId('trial-gsv')).toBeVisible()
}

/** 在试用区提交一次合成，等到页面给出试听。 */
async function submit(page: Page, text: string) {
  const before = (await latest())?.id ?? 0
  await page.getByTestId('trial-text').fill(text)
  await page.getByTestId('trial-submit').click()
  await expect.poll(async () => (await latest())?.id ?? 0).toBeGreaterThan(before)
  const record = await latest()
  await expect(page.getByTestId('inference-result-audio')).toHaveAttribute('src', `/api/gsv/inferences/${record.id}/audio`)
  return record
}

/** 在设置页开关插件。confirm 是关掉时会先弹出的连带停下确认框里应当列出的插件。 */
async function setPlugin(page: Page, name: string, enabled: boolean, confirm?: string) {
  await page.goto('/settings')
  const row = page.getByTestId(`plugin-row-${name}`)
  await expect(row).toContainText(enabled ? '已关闭' : '运行中')
  await page.getByTestId(`plugin-toggle-${name}`).click()
  if (confirm) {
    await expect(page.getByTestId('confirm-dialog')).toContainText(confirm)
    await page.getByTestId('confirm-disable').click()
  }
  await expect(row).toContainText(enabled ? '运行中' : '已关闭')
}

test.beforeAll(async () => {
  fixtures = await control('/fixtures')
})

test('没有单独的推理页：按旧地址打开退回角色页；试用区在模型这一步里，没有模型时只说有了模型就能试听', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('nav-inference')).toHaveCount(0)
  await page.goto('/inference')
  await expect(page).toHaveURL(/\/characters$/)
  await expect(page.getByTestId('character-empty')).toBeVisible()
})

test('备好角色、两条参考音频、v2Pro 与 v2ProPlus 两个模型', async () => {
  character = (await api('POST', '/api/characters', { name: '小明', language: 'zh' })).body
  refA = (await api('POST', '/api/gsv/references', form({ characterId: String(character.id), text: '第一条参考' }, { file: fixtures.wav5 }))).body
  refB = (await api('POST', '/api/gsv/references', form({ characterId: String(character.id), text: '第二条参考' }, { file: fixtures.wav6 }))).body
  pro = (await api('POST', '/api/gsv/models', form({ characterId: String(character.id), name: '专业版' }, fixtures.v2Pro))).body
  plus = (await api('POST', '/api/gsv/models', form({ characterId: String(character.id), name: '加强版' }, fixtures.v2ProPlus))).body
  expect([refA.id, refB.id, pro.id, plus.id].every((id) => id > 0)).toBe(true)
})

test('选参考音频合成出声音：参考文本和语言取登记时的那份，提交后跟进任务，成功后能试听', async ({ page }) => {
  await openTrial(page)
  // 没有上次的选择：模型用默认模型（第一个模型自动成为默认），参考音频用第一条。
  await expect(page.getByTestId('trial-model')).toHaveValue(String(pro.id))
  await expect(page.getByTestId('trial-model').locator('option:checked')).toContainText('默认')
  await expect(page.getByTestId('trial-reference')).toHaveValue(String(refA.id))

  // 换一条参考音频，合成时用它登记的文本。
  await page.getByTestId('trial-reference').selectOption(String(refB.id))
  const record = await submit(page, '今天天气不错。')
  const audio = await fakeAudio(record.id)
  expect(audio.request).toMatchObject({ text: '今天天气不错。', text_lang: 'zh', prompt_text: '第二条参考', prompt_lang: 'zh' })
  expectTransferredWeights(audio, await control(`/model?id=${pro.id}`))
})

test('v2Pro 与 v2ProPlus 的模型都能用；刷新后参考音频沿用上次的，模型回到默认模型', async ({ page }) => {
  await openTrial(page)
  // 上次用的是第二条参考音频。
  await expect(page.getByTestId('trial-reference')).toHaveValue(String(refB.id))
  await page.getByTestId('trial-model').selectOption(String(plus.id))
  await page.getByTestId('trial-reference').selectOption(String(refA.id))
  const record = await submit(page, '换成加强版。')
  expectTransferredWeights(await fakeAudio(record.id), await control(`/model?id=${plus.id}`))

  await page.reload()
  await selectCharacter(page, '小明')
  await openStep(page, 'model')
  await expect(page.getByTestId('trial-model')).toHaveValue(String(pro.id))
  await expect(page.getByTestId('trial-reference')).toHaveValue(String(refA.id))

  // 再换回 v2Pro：模型由后端切换。
  await page.getByTestId('trial-model').selectOption(String(plus.id))
  await page.getByTestId('trial-model').selectOption(String(pro.id))
  const back = await submit(page, '换回专业版。')
  expectTransferredWeights(await fakeAudio(back.id), await control(`/model?id=${pro.id}`))
})

test('点模型表某一行的“试听”：用那个模型念例句，不用先选', async ({ page }) => {
  await openTrial(page)
  const before = (await latest()).id
  await page.getByTestId(`gsv-model-listen-${plus.id}`).click()
  await expect.poll(async () => (await latest()).id).toBeGreaterThan(before)
  const record = (await latest()) as { id: number; modelId?: number }
  const detail = (await api('GET', `/api/gsv/inferences/${record.id}`)).body
  expect(detail.modelId).toBe(plus.id)
  expect(detail.text).toBe('今天天气真好。')
  await expect(page.getByTestId('trial-model')).toHaveValue(String(plus.id))
  await expect(page.getByTestId('inference-result-audio')).toHaveAttribute('src', `/api/gsv/inferences/${record.id}/audio`)
})

test('推理服务在计算容器里空闲到时自动停下，再在页面上合成会自动重新拉起', async ({ page }) => {
  await openTrial(page)
  const first = await submit(page, '停下之前的一句。')
  const before = await control('/service')
  expect(before).toMatchObject({ status: 'running' })
  // 后端把空闲时长设成两秒。
  await expect.poll(async () => (await control('/service'))?.status, { timeout: 10_000 }).toBe('stopped')
  const again = await submit(page, '停下之后的一句。')
  expect((await fakeAudio(again.id)).request.text).toBe('停下之后的一句。')
  const after = await control('/service')
  expect(after).toMatchObject({ status: 'running' })
  expect(after.id).not.toBe(before.id)
  expect(again.id).toBeGreaterThan(first.id)
})

test('参数面板里有语速：调了按调的合成，没调按默认值', async ({ page }) => {
  await openTrial(page)
  await page.getByTestId('inference-params').locator('summary').click()
  await expect(page.getByTestId('speed-control')).toBeVisible()
  await expect(page.getByTestId('param-speed-value')).toHaveText('1.00 倍')
  await page.getByTestId('param-speed').fill('1.3')
  await expect(page.getByTestId('param-speed-value')).toHaveText('1.30 倍')
  const fast = await submit(page, '说快一点。')
  expect(fast.params).toEqual({ speed: 1.3 })
  expect((await fakeAudio(fast.id)).request.speed_factor).toBe(1.3)

  await page.getByTestId('param-speed-reset').click()
  await expect(page.getByTestId('param-speed-value')).toHaveText('1.00 倍')
  const plain = await submit(page, '原速。')
  expect(plain.params).toEqual({})
  expect((await fakeAudio(plain.id)).request.speed_factor).toBe(1)
})

test('关掉语速插件：参数面板里没有它，传它的参数返回 422，合成按默认值进行；开回来又有了', async ({ page }) => {
  await setPlugin(page, 'speed', false)
  await openTrial(page)
  await page.getByTestId('inference-params').locator('summary').click()
  await expect(page.getByTestId('inference-params-empty')).toBeVisible()
  await expect(page.getByTestId('param-speed')).toHaveCount(0)

  const record = await submit(page, '没有语速插件。')
  expect(record.params).toEqual({})
  expect((await fakeAudio(record.id)).request).not.toHaveProperty('speed_factor')

  const rejected = await api('POST', '/api/gsv/inferences', {
    characterId: character.id,
    modelId: pro.id,
    referenceId: refA.id,
    text: '带着语速',
    params: { speed: 1.2 },
  })
  expect(rejected.status).toBe(422)
  expect(rejected.body.code).toBe('unknown_parameter')

  await setPlugin(page, 'speed', true)
  await openTrial(page)
  await page.getByTestId('inference-params').locator('summary').click()
  await expect(page.getByTestId('speed-control')).toBeVisible()
})

test('参考音频的文件不在了，提交时就给出提示，不调用 GSV', async ({ page }) => {
  const lost = (await api('POST', '/api/gsv/references', form({ characterId: String(character.id), text: '文件会丢' }, { file: fixtures.wav5 }))).body
  await control(`/remove-reference-file?id=${lost.id}`)
  const before = (await api('GET', '/api/tasks')).body.total
  await openTrial(page)
  await page.getByTestId('trial-reference').selectOption(String(lost.id))
  await page.getByTestId('trial-text').fill('这条合成不了。')
  await page.getByTestId('trial-submit').click()
  await expect(page.getByTestId('trial-error')).toHaveText('参考音频的文件已经不在了，请重新登记这条参考音频')
  expect((await api('GET', '/api/tasks')).body.total).toBe(before)
  await api('DELETE', `/api/gsv/references/${lost.id}`)
})

test('合成进行中能就地看到进度；结束后能试听', async ({ page }) => {
  const slow = (await api('POST', '/api/gsv/models', form({ characterId: String(character.id), name: '慢模型' }, fixtures.slow))).body
  await openTrial(page)
  await page.getByTestId('trial-model').selectOption(String(slow.id))
  await page.getByTestId('trial-text').fill('第一句。')
  await page.getByTestId('trial-submit').click()
  const first = await latest()
  await expect(page.getByTestId(`task-status-${first.taskId}`)).toHaveText('运行中')
  await expect(page.getByTestId('inference-result-audio')).toHaveAttribute('src', `/api/gsv/inferences/${first.id}/audio`, { timeout: 15_000 })
  expect((await api('DELETE', `/api/gsv/inferences/${first.id}`)).status).toBe(204)
  await api('DELETE', `/api/gsv/models/${slow.id}`)
})

test('关掉推理插件：试用区和语速随之消失，模型表还在；开回来恢复', async ({ page }) => {
  await setPlugin(page, 'inference', false, '语速')
  await expect(page.getByTestId('plugin-row-speed')).toContainText('已关闭')
  await page.goto('/characters')
  await selectCharacter(page, '小明')
  await openStep(page, 'model')
  await expect(page.getByTestId('gsv-block')).toBeVisible()
  await expect(page.getByTestId('trial-gsv')).toHaveCount(0)
  await setPlugin(page, 'inference', true)
  await setPlugin(page, 'speed', true)
  await openTrial(page)
  await page.getByTestId('inference-params').locator('summary').click()
  await expect(page.getByTestId('speed-control')).toBeVisible()
})

test('在角色页删除角色：它的推理记录和音频一起删掉', async ({ page }) => {
  const before = (await api('GET', `/api/gsv/inferences?characterId=${character.id}`)).body.total
  expect(before).toBeGreaterThan(0)
  expect((await control(`/inference-files?character=${character.id}`)).length).toBeGreaterThan(0)

  await page.goto('/characters')
  await page.getByTestId(`character-item-${character.id}`).click()
  await page.getByTestId('character-delete').click()
  await page.getByTestId('character-delete-confirm').click()
  await expect(page.getByTestId('character-empty')).toBeVisible()

  expect((await api('GET', `/api/gsv/inferences?characterId=${character.id}`)).body.total).toBe(0)
  expect(await control(`/inference-files?character=${character.id}`)).toBeNull()
})
