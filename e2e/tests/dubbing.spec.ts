import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { expect, test, type Page } from '@playwright/test'

// 字幕配音的端到端，对应 docs/dubbing.md 第 9 节里程碑 4 的完成标准：
// 新建工程 → 导入 srt → 整批合成（只启动一次推理服务）→ 看到重叠标红 → 改位置消除重叠 → 导出三种文件。
// 角色、参考音频和模型经接口备好（那部分的页面在角色和 GSV 的端到端里测过）；GSV 是替身，导出用真的 ffmpeg。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3113}`
const CONTROL = 'http://127.0.0.1:3114'
const control = async (path: string, body?: unknown) =>
  (await fetch(`${CONTROL}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) })).json()

interface Fixtures {
  video: string
  srt: string
  reference: string
  model: { gptPath: string; sovitsPath: string }
}
let fixtures: Fixtures
let character: { id: number }
let reference: { id: number }
let model: { id: number }
let projectId: number

async function api(method: string, path: string, body?: unknown) {
  const isForm = body instanceof FormData
  const response = await fetch(`${BACKEND}${path}`, {
    method,
    headers: body === undefined || isForm ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any, headers: response.headers }
}

function form(fields: Record<string, string>, files: Record<string, string>) {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, file] of Object.entries(files)) {
    data.append(key, new Blob([readFileSync(file)]), file.split('/').pop())
  }
  return data
}

async function project() {
  return (await api('GET', `/api/dubbings/${projectId}`)).body
}

async function lines() {
  return (await api('GET', `/api/dubbings/${projectId}/lines?page=1&size=100`)).body.items as Array<{
    id: number
    index: number
    state: string
    overlap: boolean
    start: number
  }>
}

/** 在设置页开关插件。 */
async function setPlugin(page: Page, name: string, enabled: boolean) {
  await page.goto('/settings')
  const row = page.getByTestId(`plugin-row-${name}`)
  await page.getByTestId(`plugin-toggle-${name}`).click()
  await expect(row).toContainText(enabled ? '运行中' : '已关闭')
}

test.beforeAll(async () => {
  fixtures = await control('/fixtures')
  character = (await api('POST', '/api/characters', { name: '小明', language: 'zh' })).body
  reference = (
    await api('POST', '/api/gsv/references', form({ characterId: String(character.id), text: '参考文本' }, { file: fixtures.reference }))
  ).body
  model = (
    await api(
      'POST',
      '/api/gsv/models',
      form(
        { characterId: String(character.id), name: '示例模型' },
        { gpt: fixtures.model.gptPath, sovits: fixtures.model.sovitsPath },
      ),
    )
  ).body
})

test('空状态：写明这里会放什么；新建配音先问手里有什么，选角色时显示它能出哪些声', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('nav-dubbing').click()
  await expect(page).toHaveURL(/\/dubbings$/)
  await expect(page.getByTestId('dubbing-empty')).toContainText('新建配音')

  await page.getByTestId('dubbing-new').click()
  const dialog = page.getByTestId('dubbing-create-dialog')
  await expect(dialog).toContainText('你手里有什么')
  for (const material of ['video-voice', 'video-subtitle', 'audio', 'script']) {
    await expect(page.getByTestId(`material-${material}`)).toBeVisible()
  }
  // 界面上不出现引擎名。
  await expect(dialog).not.toContainText(/GSV|RVC/)

  await page.getByTestId('material-video-subtitle').click()
  await page.getByTestId('dubbing-new-title').fill('第一集配音')
  await page.getByTestId('dubbing-new-character').selectOption(String(character.id))
  await expect(page.getByTestId('dubbing-character-voices').getByTestId('voice-mark-tts')).toBeVisible()
  await page.getByTestId('dubbing-new-file').setInputFiles(fixtures.video)
  await page.getByTestId('dubbing-new-subtitle').setInputFiles(fixtures.srt)
  await page.getByTestId('dubbing-create').click()

  await expect(page.getByTestId('dubbing-detail')).toBeVisible()
  await expect(page.getByTestId('dubbing-title')).toHaveText('第一集配音')
  const list = (await api('GET', '/api/dubbings')).body as Array<{ id: number; title: string; material: string }>
  projectId = list[0]!.id
  expect(list[0]).toMatchObject({ title: '第一集配音', material: 'video-subtitle' })
  // 编辑页不显示工程列表；回到列表页看卡片。
  await page.getByTestId('dubbing-back').click()
  await expect(page).toHaveURL(/\/dubbings$/)
  await expect(page.getByTestId(`dubbing-item-icon-${projectId}`)).toHaveAttribute('data-icon', 'video')
})

test('编辑页：顶部写着角色和默认出声方式；台词表一行一句，声音沿用默认显示灰色“默认”，没生成的写“未生成”', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  await expect(page.getByTestId('dubbing-character-name')).toHaveText('小明')
  await expect(page.getByTestId('dubbing-default-voice').getByTestId('voice-mark-tts')).toBeVisible()
  await expect(page.getByTestId('export-primary')).toHaveText('导出成片')
  const all = await lines()
  expect(all).toHaveLength(3)
  for (const line of all) {
    await expect(page.getByTestId(`line-voice-${line.id}`)).toContainText('TTS')
    await expect(page.getByTestId(`line-voice-${line.id}`)).toContainText('默认')
    await expect(page.getByTestId(`line-status-${line.id}`)).toContainText('未生成')
  }
  await expect(page.getByTestId('dubbing-regenerate')).toHaveText('生成剩下的 3 句')
  await expect(page.getByTestId('dubbing-model-name')).toHaveText('示例模型')
  await expect(page.getByTestId('dubbing-reference')).toContainText('参考文本')
  // 视频在左上角；工程统计并进了进度栏。
  await expect(page.getByTestId('dubbing-video')).toBeVisible()
  await expect(page.getByTestId('dubbing-progress-summary')).toContainText('已生成 0 / 3')
})

test('生成所有需要重新生成的：只启动一次推理服务，边合成边显示已完成几句，生成好的点一下就能听', async ({ page }) => {
  const before = (await control('/service-starts')).count as number
  await page.goto(`/dubbings?id=${projectId}`)
  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId('dubbing-stream')).toBeVisible()
  await expect(page.getByTestId('dubbing-stream-count')).toContainText('/3 句')
  const all = await lines()
  for (const line of all) {
    await expect(page.getByTestId(`line-status-${line.id}`)).toContainText('已生成', { timeout: 30_000 })
  }
  await expect(page.getByTestId('dubbing-regenerate')).toHaveCount(0)
  await expect(page.getByTestId('export-primary')).toHaveText('导出成片')
  expect((await control('/service-starts')).count).toBe(before + 1)

  await page.getByTestId(`line-play-${all[0]!.id}`).click()
  await expect(page.getByTestId('line-audio')).toHaveAttribute('src', new RegExp(`/lines/${all[0]!.id}/audio`))
})

test('逐句面板：改文字后这一句写“需要重新生成”和原因，补生成后历史里多一版，可以选回旧的一版', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  const [first, second] = await lines()
  await page.getByTestId(`line-row-${first!.id}`).click()
  await expect(page.getByTestId('line-panel')).toBeVisible()
  await page.getByTestId('line-text').fill('改过的第一句')
  await page.getByTestId('line-save').click()
  await expect(page.getByTestId(`line-status-${first!.id}`)).toContainText('需要重新生成')
  await expect(page.getByTestId(`line-reason-${first!.id}`)).toHaveText('改了文字')
  await expect(page.getByTestId(`line-status-${second!.id}`)).toContainText('已生成')
  await expect(page.getByTestId('dubbing-regenerate')).toHaveText('生成剩下的 1 句')

  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId(`line-status-${first!.id}`)).toContainText('已生成', { timeout: 30_000 })
  const versions = (await api('GET', `/api/dubbings/${projectId}/lines/${first!.id}/versions`)).body as Array<{ id: number; selected: boolean }>
  expect(versions).toHaveLength(2)
  expect((await lines())[1]!.id).toBe(second!.id)
  await expect(page.getByTestId('line-history')).toBeVisible()
  const older = versions.find((version) => !version.selected)!
  await page.getByTestId(`history-select-${older.id}`).click()
  // 旧的一版是改文字之前合成的，选它之后这一句又成了需要重新生成。
  await expect(page.getByTestId(`line-status-${first!.id}`)).toContainText('需要重新生成')
  await expect(page.getByTestId(`line-reason-${first!.id}`)).toHaveText('改了文字')
  // 再补生成一次，让后面的用例面对的都是可以导出的句子。
  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId(`line-status-${first!.id}`)).toContainText('已生成', { timeout: 30_000 })
})

test('逐句面板的声音：直接三选一；选了别的提示“这一句单独设置”，恢复默认后跟着工程走', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  const [, second] = await lines()
  await page.getByTestId(`line-row-${second!.id}`).click()
  // 这是没有自己录音的工程，没有“变声”这一项。
  await expect(page.getByTestId('line-voice-option-convert')).toHaveCount(0)
  await expect(page.getByTestId('line-voice-option-tts')).toContainText('默认')
  await expect(page.getByTestId('line-override-note')).toHaveCount(0)
  // 选 TTS 时才有模型、参考音频、语速。
  await expect(page.getByTestId('line-model')).toBeVisible()
  await expect(page.getByTestId('line-reference')).toBeVisible()
  await expect(page.getByTestId('line-speed')).toBeVisible()

  await page.getByTestId('line-voice-option-silent').click()
  await expect(page.getByTestId('line-override-note')).toContainText('这一句单独设置')
  await expect(page.getByTestId(`line-voice-${second!.id}`)).toContainText('静音')
  await expect(page.getByTestId('line-model')).toHaveCount(0)
  await expect.poll(async () => (await lines())[1]!.state).toBe('silent')

  await page.getByTestId('line-restore-default').click()
  await expect(page.getByTestId('line-override-note')).toHaveCount(0)
  await expect(page.getByTestId(`line-voice-${second!.id}`)).toContainText('默认')
})

test('语速放在 TTS 那块：整个工程共用，改了存到工程上', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  const [first] = await lines()
  await page.getByTestId(`line-row-${first!.id}`).click()
  await page.getByTestId('line-speed').fill('1.25')
  await expect.poll(async () => (await project()).speed).toBe(1.25)
  await page.getByTestId('line-speed').fill('1')
  await expect.poll(async () => (await project()).speed).toBe(1)
})

test('时间轴默认收成细条，重叠标红；展开后有原声、配音两条轨，重叠的段标红且不上下错开', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  const all = await lines()
  await expect(page.getByTestId('timeline-strip')).toBeVisible()
  await expect(page.getByTestId('timeline-track-orig')).toHaveCount(0)
  await expect(page.getByTestId('timeline-overlap-count')).toContainText('1 处重叠')
  await page.getByTestId('timeline-toggle').click()
  await expect(page.getByTestId('timeline-track-orig')).toContainText('原声')
  await expect(page.getByTestId('timeline-track-dub')).toContainText('配音')
  await expect(page.getByTestId(`timeline-overlap-${all[0]!.id}`)).toBeVisible()
  // 前两句重叠，它们在配音轨里仍在同一行。
  const a = await page.getByTestId(`timeline-dub-${all[0]!.id}`).boundingBox()
  const b = await page.getByTestId(`timeline-dub-${all[1]!.id}`).boundingBox()
  expect(a!.y).toBe(b!.y)

  // 拖开第二句消除重叠（只改位置，不重新合成）。
  await api('PATCH', `/api/dubbings/${projectId}/lines/${all[1]!.id}`, { start: 3 })
  await page.reload()
  await expect(page.getByTestId('timeline-overlap-count')).toHaveCount(0)
})

test('从某个时间点预听：视频静音，服务端混出原音轨加配音', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  await expect(page.getByTestId('dubbing-video')).toBeVisible()
  await page.getByTestId('preview-start').click()
  await expect(page.getByTestId('preview-audio')).toHaveAttribute('src', /^blob:/, { timeout: 15_000 })
})

test('导出：主按钮导出成片，选原音轨音量，成功后三个文件都能下载', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  await page.getByTestId('export-primary').click()
  await page.getByTestId('export-volume').fill('0.8')
  await page.getByTestId('export-start').click()
  await expect.poll(async () => (await api('GET', `/api/dubbings/${projectId}/exports`)).body[0]?.status, { timeout: 30_000 }).toBe('succeeded')
  const record = (await api('GET', `/api/dubbings/${projectId}/exports`)).body[0]
  await expect(page.getByTestId(`export-status-${record.id}`)).toHaveText('成功')
  for (const kind of ['video', 'audio', 'subtitle']) {
    await expect(page.getByTestId(`export-${kind}-${record.id}`)).toBeVisible()
    expect((await api('GET', `/api/dubbings/${projectId}/exports/${record.id}/download?kind=${kind}`)).status).toBe(200)
  }
  const output = `${process.env.CYRANO_E2E_OUTPUT ?? '/tmp'}/cyrano-e2e-${record.id}.mp4`
  writeFileSync(output, (await api('GET', `/api/dubbings/${projectId}/exports/${record.id}/download?kind=video`)).body as Buffer)
  const digest = (file: string) =>
    execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim()
  expect(digest(output)).toBe(digest(fixtures.video))
})

test('配音的任务显示在顶栏浮层里，写着所属的工程，点它跳回这个工程', async ({ page }) => {
  const other = await api('POST', '/api/dubbings', form({ title: '另一个工程', characterId: String(character.id), material: 'video-subtitle' }, { file: fixtures.video, subtitle: fixtures.srt }))
  expect(other.status).toBe(201)
  await page.goto(`/dubbings?id=${other.body.id}`)
  await expect(page.getByTestId('dubbing-title')).toHaveText('另一个工程')

  const tasks = (await api('GET', '/api/tasks?type=dubbing')).body.items as Array<{ id: number; belongsTo: { type: string; id: number } | null }>
  const task = tasks.find((item) => item.belongsTo!.id === projectId)!
  await page.getByTestId('task-entry').click()
  await page.getByTestId('task-show-all').check()
  await expect(page.getByTestId(`task-owner-${task.id}`)).toHaveText('第一集配音')
  await page.getByTestId(`task-owner-${task.id}`).click()
  await expect(page).toHaveURL(new RegExp(`/dubbings\\?id=${projectId}$`))
  await expect(page.getByTestId('dubbing-title')).toHaveText('第一集配音')
})

test('关掉 TTS 声音来源插件：生成按钮、TTS 选项和模型控件消失，工程和已生成的照常能看；开回来恢复', async ({ page }) => {
  await setPlugin(page, 'dubbing-gsv', false)
  await page.goto(`/dubbings?id=${projectId}`)
  await expect(page.getByTestId('dubbing-detail')).toBeVisible()
  await expect(page.getByTestId('dubbing-regenerate')).toHaveCount(0)
  const [first] = await lines()
  await page.getByTestId(`line-row-${first!.id}`).click()
  await expect(page.getByTestId('line-voice-option-tts')).toHaveCount(0)
  await expect(page.getByTestId('line-model')).toHaveCount(0)
  await expect(page.getByTestId('dubbing-default-voice').getByTestId('voice-mark-tts')).toHaveCount(0)

  await setPlugin(page, 'dubbing-gsv', true)
  await page.goto(`/dubbings?id=${projectId}`)
  await expect(page.getByTestId('dubbing-default-voice').getByTestId('voice-mark-tts')).toBeVisible()
})

// ---- 里程碑 9 完成标准：一段几百句的视频，改几句文字、换几句声音后，只重新生成这几句，导出成片 ----
test('两百句的视频：在页面上改几句文字、换一句的参考音频、静音一句，一键只重新生成改动的几句，再导出成片', async ({ page }) => {
  const stamp = (seconds: number) =>
    `00:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')},000`
  const srtText = Array.from({ length: 200 }, (_, index) => `${index + 1}\n${stamp(index % 29)} --> ${stamp((index % 29) + 1)}\n第${index + 1}句\n`).join('\n')
  const file = `${process.env.CYRANO_E2E_OUTPUT ?? '/tmp'}/cyrano-e2e-200.srt`
  writeFileSync(file, srtText)
  const created = await api('POST', '/api/dubbings', form({ title: '两百句', characterId: String(character.id), material: 'video-subtitle' }, { file: fixtures.video, subtitle: file }))
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  const id = created.body.id as number
  const wait = async (taskId: number) => {
    await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status, { timeout: 90_000 }).toBe('succeeded')
  }
  const first = await api('POST', `/api/dubbings/${id}/regenerate`)
  expect(first.body.count).toBe(200)
  await wait(first.body.taskId)
  const all = async () =>
    (await api('GET', `/api/dubbings/${id}/lines?page=1&size=100`)).body.items.concat(
      (await api('GET', `/api/dubbings/${id}/lines?page=2&size=100`)).body.items,
    ) as Array<{ id: number; versionCount: number; state: string }>
  const before = await all()
  const another = (await api('POST', '/api/gsv/references', form({ characterId: String(character.id), text: '另一条' }, { file: fixtures.reference }))).body

  await page.goto(`/dubbings?id=${id}`)
  await expect(page.getByTestId('lines-total')).toContainText('200')
  // 改两句文字。
  for (const [index, text] of [[10, '改过的十一句'], [50, '改过的五十一句']] as Array<[number, string]>) {
    await page.getByTestId(`line-row-${before[index]!.id}`).scrollIntoViewIfNeeded()
    await page.getByTestId(`line-row-${before[index]!.id}`).click()
    await page.getByTestId('line-text').fill(text)
    await page.getByTestId('line-save').click()
    await expect(page.getByTestId(`line-status-${before[index]!.id}`)).toContainText('需要重新生成')
  }
  // 换一句的参考音频。
  await page.getByTestId(`line-row-${before[120]!.id}`).scrollIntoViewIfNeeded()
  await page.getByTestId(`line-row-${before[120]!.id}`).click()
  await page.getByTestId('line-reference').selectOption(String(another.id))
  await expect(page.getByTestId(`line-status-${before[120]!.id}`)).toContainText('需要重新生成')
  // 静音一句：不在要重新生成的里面。
  await page.getByTestId(`line-row-${before[150]!.id}`).scrollIntoViewIfNeeded()
  await page.getByTestId(`line-row-${before[150]!.id}`).click()
  await page.getByTestId('line-voice-option-silent').click()
  await expect(page.getByTestId('dubbing-regenerate')).toHaveText('生成剩下的 3 句')

  await page.getByTestId('dubbing-regenerate').click()
  await expect.poll(async () => (await all()).filter((line) => line.versionCount === 2).length, { timeout: 60_000 }).toBe(3)
  const after = await all()
  expect(after.filter((line) => line.versionCount === 2).map((line) => line.id)).toEqual([before[10]!.id, before[50]!.id, before[120]!.id])
  expect(after.filter((line) => line.versionCount === 1)).toHaveLength(197)

  await page.getByTestId('export-primary').click()
  await page.getByTestId('export-volume').fill('0')
  await page.getByTestId('export-start').click()
  await expect.poll(async () => (await api('GET', `/api/dubbings/${id}/exports`)).body[0]?.status, { timeout: 60_000 }).toBe('succeeded')
  const record = (await api('GET', `/api/dubbings/${id}/exports`)).body[0]
  await expect(page.getByTestId(`export-video-${record.id}`)).toBeVisible()
  const video = await api('GET', `/api/dubbings/${id}/exports/${record.id}/download?kind=video`)
  expect(video.status).toBe(200)
  const out = `${process.env.CYRANO_E2E_OUTPUT ?? '/tmp'}/cyrano-e2e-200.mp4`
  writeFileSync(out, video.body)
  const digest = (f: string) =>
    execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim()
  expect(digest(out)).toBe(digest(fixtures.video))
})

// ---- 里程碑 10：合成、导出各故意弄错一次，在出错处看到原因和下一步（清洗、训练在 training.spec.ts） ----
test('合成弄错一次（显存不够）：配音页上写明原因和下一步，逐句面板写这一句为什么失败，原文在看日志里；排除后重试做完', async ({ page }) => {
  const file = `${process.env.CYRANO_E2E_OUTPUT ?? '/tmp'}/cyrano-e2e-fail.srt`
  writeFileSync(file, '1\n00:00:00,000 --> 00:00:01,000\n[fail]第一句\n\n2\n00:00:02,000 --> 00:00:03,000\n[fail]第二句\n')
  const created = await api('POST', '/api/dubbings', form({ title: '合成会出错', characterId: String(character.id), material: 'video-subtitle' }, { file: fixtures.video, subtitle: file }))
  expect(created.status).toBe(201)
  const id = created.body.id as number
  await control('/fake', { ttsFailException: 'RuntimeError: CUDA out of memory' })

  await page.goto(`/dubbings?id=${id}`)
  await page.getByTestId('dubbing-regenerate').click()
  await expect.poll(async () => (await api('GET', '/api/tasks?type=dubbing&status=failed')).body.items.filter((task: { belongsTo: { id: number } }) => task.belongsTo.id === id).length).toBe(1)
  const task = (await api('GET', '/api/tasks?type=dubbing&status=failed')).body.items.find((item: { belongsTo: { id: number } }) => item.belongsTo.id === id)
  const error = page.getByTestId(`task-error-${task.id}`)
  await expect(error).toContainText('显卡显存不够')
  await expect(page.getByTestId(`task-error-next-${task.id}`)).toContainText('关掉其他占用显卡的程序')
  await expect(error).not.toContainText('CUDA')
  await page.getByTestId(`task-log-toggle-${task.id}`).click()
  await expect(page.getByTestId(`task-log-${task.id}`)).toContainText('CUDA out of memory')

  // 逐句面板里，这一句为什么失败也写成人话。
  const [first] = (await api('GET', `/api/dubbings/${id}/lines?page=1&size=100`)).body.items as Array<{ id: number }>
  await page.getByTestId(`line-row-${first!.id}`).click()
  await expect(page.getByTestId('line-failure')).toContainText('显卡显存不够')

  // 排除原因后重试：失败的句子补合成。
  await control('/fake', { ttsFailException: null })
  const all = (await api('GET', `/api/dubbings/${id}/lines?page=1&size=100`)).body.items as Array<{ id: number }>
  for (const line of all) {
    expect((await api('PATCH', `/api/dubbings/${id}/lines/${line.id}`, { text: '改好的一句', regenerate: false })).status).toBe(200)
  }
  await page.getByTestId(`task-retry-${task.id}`).click()
  for (const line of all) await expect(page.getByTestId(`line-status-${line.id}`)).toContainText('已生成', { timeout: 30_000 })
})

test('导出弄错一次（视频文件坏了）：导出面板里写明哪一步出了什么错和下一步，原文在看日志里', async ({ page }) => {
  const created = await api('POST', '/api/dubbings', form({ title: '导出会出错', characterId: String(character.id), material: 'video-subtitle' }, { file: fixtures.video, subtitle: fixtures.srt }))
  expect(created.status).toBe(201)
  const id = created.body.id as number
  await control(`/corrupt-video?id=${id}`)

  await page.goto(`/dubbings?id=${id}`)
  await page.getByTestId('export-primary').click()
  await page.getByTestId('export-allow-incomplete').check()
  await page.getByTestId('export-start').click()
  await expect.poll(async () => (await api('GET', `/api/dubbings/${id}/exports`)).body[0]?.status, { timeout: 30_000 }).toBe('failed')
  const record = (await api('GET', `/api/dubbings/${id}/exports`)).body[0]
  const error = page.getByTestId(`task-error-${record.taskId}`)
  await expect(error).toContainText('成片出错：文件格式不对或已损坏')
  await expect(page.getByTestId(`task-error-next-${record.taskId}`)).toContainText('换一个文件')
  await expect(error).not.toContainText('Invalid data')
  await page.getByTestId(`task-log-toggle-${record.taskId}`).click()
  await expect(page.getByTestId(`task-log-${record.taskId}`)).toContainText('Invalid data found')
  await expect(page.getByTestId(`task-retry-${record.taskId}`)).toBeVisible()
})
