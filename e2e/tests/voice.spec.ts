import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

// 变声配音的端到端，对应 docs/dubbing.md 第 9 节里程碑 7 的完成标准：
// 用自己录的视频新建变声配音工程 → 识别生成台词 → 选变声模型和变调、整条音轨变声一次 →
// 换掉其中几句（一句换成 GSV 合成、一句静音）→ 导出成片。
// 角色、模型、参考音频经接口备好（那部分的页面在各自的端到端里测过）；识别、RVC、GSV 都是替身，导出用真的 ffmpeg。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3117}`
const CONTROL = 'http://127.0.0.1:3118'
const control = async (path: string) => (await fetch(`${CONTROL}${path}`)).json()

interface Fixtures {
  video: string
  audio: string
  reference: string
  gsvModel: { gptPath: string; sovitsPath: string }
  rvcModel: string
}
let fixtures: Fixtures
let character: { id: number }
let reference: { id: number }
let gsvModel: { id: number }
let rvcModel: { id: number }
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
  return { status: response.status, body: data as any }
}

function form(fields: Record<string, string>, files: Record<string, string>) {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  for (const [key, file] of Object.entries(files)) {
    data.append(key, new Blob([readFileSync(file)]), file.split('/').pop())
  }
  return data
}

const project = async () => (await api('GET', `/api/dubbings/${projectId}`)).body
const lines = async () =>
  (await api('GET', `/api/dubbings/${projectId}/lines?page=1&size=100`)).body.items as Array<{
    id: number
    state: string
    text: string
    voiceSource: string | null
    audioDuration: number | null
  }>

test.beforeAll(async () => {
  fixtures = await control('/fixtures')
  character = (await api('POST', '/api/characters', { name: '小明', language: 'zh' })).body
  reference = (
    await api('POST', '/api/gsv/references', form({ characterId: String(character.id), text: '参考文本' }, { file: fixtures.reference }))
  ).body
  gsvModel = (
    await api(
      'POST',
      '/api/gsv/models',
      form(
        { characterId: String(character.id), name: '示例模型' },
        { gpt: fixtures.gsvModel.gptPath, sovits: fixtures.gsvModel.sovitsPath },
      ),
    )
  ).body
  rvcModel = (
    await api('POST', '/api/rvc/models/import', form({ characterId: String(character.id), name: '角色变声模型' }, { file: fixtures.rvcModel }))
  ).body
})

test('新建变声配音：选“视频，里面有我念的台词”和角色，建好就开始识别，台词表里出现三句', async ({ page }) => {
  await page.goto('/dubbings')
  await page.getByTestId('dubbing-new').click()
  await page.getByTestId('material-video-voice').click()
  await page.getByTestId('dubbing-new-title').fill('我的录音')
  await page.getByTestId('dubbing-new-character').selectOption(String(character.id))
  // 选角色时显示它既能变声也能 TTS。
  const voices = page.getByTestId('dubbing-character-voices')
  await expect(voices.getByTestId('voice-mark-conversion')).toBeVisible()
  await expect(voices.getByTestId('voice-mark-tts')).toBeVisible()
  await page.getByTestId('dubbing-new-file').setInputFiles(fixtures.video)
  await page.getByTestId('dubbing-create').click()

  await expect(page.getByTestId('dubbing-title')).toHaveText('我的录音')
  await expect(page.getByTestId('dubbing-default-voice').getByTestId('voice-mark-conversion')).toBeVisible()
  await expect(page.getByTestId('lines-total')).toContainText('3 句', { timeout: 30_000 })
  const list = (await api('GET', '/api/dubbings')).body as Array<{ id: number; kind: string; material: string }>
  projectId = list[0]!.id
  expect(list[0]).toMatchObject({ kind: 'voice', material: 'video-voice' })
  const all = await lines()
  expect(all.map((line) => line.text)).toEqual(['识别的第一句', '识别的第二句', '识别的第三句'])
  // 编辑页不显示工程列表；回列表页看卡片图标。
  await page.getByTestId('dubbing-back').click()
  await expect(page.getByTestId(`dubbing-item-icon-${projectId}`)).toHaveAttribute('data-icon', 'video')
})

test('还没选变声模型：句子写“不能生成”和原因；在“更改”里选模型和变调后就能生成', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  const all = await lines()
  await page.getByTestId('dubbing-change').click()
  await page.getByTestId('rvc-model').selectOption('')
  await expect(page.getByTestId(`line-status-${all[0]!.id}`)).toContainText('不能生成')
  await expect(page.getByTestId(`line-reason-${all[0]!.id}`)).toContainText('变声模型')

  await page.getByTestId('rvc-model').selectOption(String(rvcModel.id))
  await expect.poll(async () => (await project()).conversionModelId).toBe(rvcModel.id)
  await page.getByTestId('rvc-pitch').fill('4')
  await page.getByTestId('rvc-pitch').press('Enter')
  await expect.poll(async () => (await project()).pitchShift).toBe(4)
  await expect(page.getByTestId(`line-status-${all[0]!.id}`)).toContainText('未生成')
})

test('生成所有需要重新生成的：整条音轨变声一次，三句都已生成', async ({ page }) => {
  const before = (await control('/convert-calls')).count as number
  await page.goto(`/dubbings?id=${projectId}`)
  await expect(page.getByTestId('dubbing-regenerate')).toHaveText('生成剩下的 3 句')
  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId('dubbing-progress-summary')).toContainText('已生成 3 / 3', { timeout: 30_000 })
  expect((await control('/convert-calls')).count).toBe(before + 1)
  await page.getByTestId('dubbing-change').click()
  await expect(page.getByTestId('rvc-conversion-summary')).toContainText('变调 4')
  expect((await lines()).map((line) => line.state)).toEqual(['ready', 'ready', 'ready'])
})

test('改变调后各句写“需要重新生成”，页面提示；改字幕文字不让变好的声音过期', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  const first = (await lines())[0]!
  await page.getByTestId(`line-row-${first.id}`).click()
  await page.getByTestId('line-text').fill('改过的字幕')
  await page.getByTestId('line-save').click()
  await expect(page.getByTestId(`line-row-${first.id}`)).toContainText('改过的字幕')
  await expect(page.getByTestId(`line-status-${first.id}`)).toContainText('已生成')

  await page.getByTestId('dubbing-change').click()
  await page.getByTestId('rvc-pitch').fill('-2')
  await page.getByTestId('rvc-pitch').press('Enter')
  await expect(page.getByTestId('rvc-conversion-outdated')).toBeVisible()
  await expect(page.getByTestId(`line-status-${first.id}`)).toContainText('需要重新生成')
  await expect(page.getByTestId(`line-reason-${first.id}`)).toHaveText('换了变声设置')

  const before = (await control('/convert-calls')).count as number
  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId('dubbing-progress-summary')).toContainText('已生成 3 / 3', { timeout: 30_000 })
  expect((await control('/convert-calls')).count).toBe(before + 1)
  await expect(page.getByTestId('rvc-conversion-summary')).toContainText('变调 -2')
})

test('换掉其中几句：第二句换成 TTS，第三句静音；变声的句子位置跟着原声', async ({ page }) => {
  await api('PATCH', `/api/dubbings/${projectId}`, { modelId: gsvModel.id, referenceId: reference.id })
  await page.goto(`/dubbings?id=${projectId}`)
  const [first, second, third] = await lines()

  // 有自己录音的工程，声音三选一里有“变声”，默认的是它。
  await page.getByTestId(`line-row-${first!.id}`).click()
  await expect(page.getByTestId('line-voice-option-convert')).toContainText('默认')
  await expect(page.getByText('变声的句子位置跟着原声')).toBeVisible()
  await expect(page.getByTestId('line-model')).toHaveCount(0)

  await page.getByTestId(`line-row-${second!.id}`).click()
  await page.getByTestId('line-voice-option-tts').click()
  await expect(page.getByTestId('line-override-note')).toContainText('这一句单独设置')
  await expect(page.getByTestId(`line-status-${second!.id}`)).toContainText('需要重新生成')
  await expect(page.getByTestId(`line-reason-${second!.id}`)).toHaveText('换了声音')
  await expect(page.getByTestId('line-model')).toBeVisible()
  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId(`line-status-${second!.id}`)).toContainText('已生成', { timeout: 30_000 })
  await expect.poll(async () => (await lines())[1]!.audioDuration).toBeGreaterThan(1.5)
  expect((await lines())[1]!.voiceSource).toBe('gsv')

  await page.getByTestId(`line-row-${third!.id}`).click()
  await page.getByTestId('line-voice-option-silent').click()
  await expect(page.getByTestId(`line-status-${third!.id}`)).toContainText('无需生成')
  await expect(page.getByTestId(`line-voice-${third!.id}`)).toContainText('静音')
  expect((await lines()).map((line) => line.state)).toEqual(['ready', 'ready', 'silent'])
  await expect(page.getByTestId(`line-voice-${first!.id}`)).toContainText('变声')
  await expect(page.getByTestId(`line-voice-${second!.id}`)).toContainText('TTS')
  await expect(page.getByTestId(`line-voice-${third!.id}`)).toContainText('静音')
})

test('导出成片、配音音轨和字幕，三个都能下载', async ({ page }) => {
  await page.goto(`/dubbings?id=${projectId}`)
  await page.getByTestId('export-primary').click()
  await page.getByTestId('export-volume').fill('0')
  await page.getByTestId('export-start').click()
  await expect.poll(async () => (await api('GET', `/api/dubbings/${projectId}/exports`)).body[0]?.status, { timeout: 30_000 }).toBe('succeeded')
  const record = (await api('GET', `/api/dubbings/${projectId}/exports`)).body[0]
  for (const kind of ['video', 'audio', 'subtitle']) {
    await expect(page.getByTestId(`export-${kind}-${record.id}`)).toBeVisible()
    expect((await api('GET', `/api/dubbings/${projectId}/exports/${record.id}/download?kind=${kind}`)).status).toBe(200)
  }
  const subtitle = (await api('GET', `/api/dubbings/${projectId}/exports/${record.id}/download?kind=subtitle`)).body as Buffer
  expect(subtitle.toString()).toContain('改过的字幕')
})

test('关掉变声插件：变声设置和“变声”选项消失，已变好的句子照常能看，识别还在', async ({ page }) => {
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-dubbing-rvc').click()
  await expect(page.getByTestId('plugin-row-dubbing-rvc')).toContainText('已关闭')
  await page.goto(`/dubbings?id=${projectId}`)
  await expect(page.getByTestId('dubbing-detail')).toBeVisible()
  const [first] = await lines()
  await page.getByTestId(`line-row-${first!.id}`).click()
  await expect(page.getByTestId('line-voice-option-convert')).toHaveCount(0)
  await page.getByTestId('dubbing-change').click()
  await expect(page.getByTestId('rvc-settings')).toHaveCount(0)
  await page.getByTestId('dubbing-import-toggle').click()
  await expect(page.getByTestId('recognize')).toBeVisible()
  expect((await project()).readyLineCount).toBe(2)
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-dubbing-rvc').click()
  await expect(page.getByTestId('plugin-row-dubbing-rvc')).toContainText('运行中')
})

// ---- 配音页重做第一段：音频和文稿，没有画面，导出音频和字幕（docs/dubbing.md 第 9 节里程碑 9 的完成标准之二）----
// 两条都从新建配音的对话框开始，在编辑页上走完。

const secondsOf = (file: string) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }))

test('一段我念的音频：页面上新建，自动识别，整条音轨变声，导出音频和字幕，没有成片', async ({ page }) => {
  await page.goto('/dubbings')
  await page.getByTestId('dubbing-new').click()
  await page.getByTestId('material-audio').click()
  await page.getByTestId('dubbing-new-title').fill('我念的音频')
  await page.getByTestId('dubbing-new-character').selectOption(String(character.id))
  await page.getByTestId('dubbing-new-file').setInputFiles(fixtures.audio)
  await page.getByTestId('dubbing-create').click()
  await expect(page.getByTestId('dubbing-title')).toHaveText('我念的音频')
  await expect(page.getByTestId('lines-total')).toContainText('3 句', { timeout: 30_000 })

  const audioProject = ((await api('GET', '/api/dubbings')).body as Array<{ id: number; material: string }>).find((item) => item.material === 'audio')!
  // 编辑页不显示工程列表；回列表页看卡片图标，再点回编辑页。
  await page.getByTestId('dubbing-back').click()
  await expect(page.getByTestId(`dubbing-item-icon-${audioProject.id}`)).toHaveAttribute('data-icon', 'audio')
  await page.getByTestId(`dubbing-item-${audioProject.id}`).click()
  // 没有画面：左上角是波形，主按钮是“导出音频”。
  await expect(page.getByTestId('dubbing-waveform')).toBeVisible()
  await expect(page.getByTestId('dubbing-video')).toHaveCount(0)
  await expect(page.getByTestId('export-primary')).toHaveText('导出音频')
  await expect(page.getByTestId('dubbing-default-voice').getByTestId('voice-mark-conversion')).toBeVisible()

  await expect(page.getByTestId('dubbing-regenerate')).toHaveText('生成剩下的 3 句')
  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId('dubbing-progress-summary')).toContainText('已生成 3 / 3', { timeout: 30_000 })
  const detail = (await api('GET', `/api/dubbings/${audioProject.id}`)).body
  expect(detail).toMatchObject({ readyLineCount: 3, regenerateCount: 0, hasVideo: false })

  await page.getByTestId('export-primary').click()
  await page.getByTestId('export-start').click()
  await expect.poll(async () => (await api('GET', `/api/dubbings/${audioProject.id}/exports`)).body[0]?.status, { timeout: 30_000 }).toBe('succeeded')
  const record = (await api('GET', `/api/dubbings/${audioProject.id}/exports`)).body[0]
  await expect(page.getByTestId(`export-audio-${record.id}`)).toBeVisible()
  await expect(page.getByTestId(`export-subtitle-${record.id}`)).toBeVisible()
  await expect(page.getByTestId(`export-video-${record.id}`)).toHaveCount(0)
  const paths: Record<string, string> = {}
  for (const kind of ['audio', 'subtitle']) {
    const reply = await api('GET', `/api/dubbings/${audioProject.id}/exports/${record.id}/download?kind=${kind}`)
    expect(reply.status).toBe(200)
    paths[kind] = join(tmpdir(), `cyrano-e2e-audio-${record.id}.${kind === 'audio' ? 'wav' : 'srt'}`)
    writeFileSync(paths[kind]!, reply.body)
  }
  expect(Math.abs(secondsOf(paths.audio!) - detail.duration)).toBeLessThan(0.5)
  expect((readFileSync(paths.subtitle!, 'utf8').match(/-->/g) ?? []).length).toBe(3)
})

test('一篇文稿：页面上新建，按句拆开、TTS 一句接一句排好，静音一句后面跟着挪，导出音频和字幕', async ({ page }) => {
  await page.goto('/dubbings')
  await page.getByTestId('dubbing-new').click()
  await page.getByTestId('material-script').click()
  await page.getByTestId('dubbing-new-title').fill('朗读稿')
  await page.getByTestId('dubbing-new-character').selectOption(String(character.id))
  await page.getByTestId('dubbing-new-text').fill('清晨的雨还没有停。她撑着一把旧伞，慢慢走过石桥！\n\n那间小店的灯，还亮着。')
  await page.getByTestId('dubbing-create').click()
  await expect(page.getByTestId('dubbing-title')).toHaveText('朗读稿')

  const scriptProject = ((await api('GET', '/api/dubbings')).body as Array<{ id: number; material: string }>).find((item) => item.material === 'script')!
  // 编辑页不显示工程列表；回列表页看卡片图标，再点回编辑页。
  await page.getByTestId('dubbing-back').click()
  await expect(page.getByTestId(`dubbing-item-icon-${scriptProject.id}`)).toHaveAttribute('data-icon', 'script')
  await page.getByTestId(`dubbing-item-${scriptProject.id}`).click()
  // 没有画面也没有波形：左上角是文稿原文；声音只有 TTS 和静音。
  await expect(page.getByTestId('dubbing-script')).toContainText('清晨的雨还没有停')
  await expect(page.getByTestId('dubbing-video')).toHaveCount(0)
  await expect(page.getByTestId('export-primary')).toHaveText('导出音频')
  const read = async () =>
    (await api('GET', `/api/dubbings/${scriptProject.id}/lines?page=1&size=100`)).body.items as Array<{ id: number; start: number; end: number; state: string; estimated: boolean }>
  const initial = await read()
  expect(initial).toHaveLength(3)
  await expect(page.getByTestId(`line-time-${initial[1]!.id}`)).toContainText('约')

  await page.getByTestId('dubbing-regenerate').click()
  await expect(page.getByTestId('dubbing-progress-summary')).toContainText('已生成 3 / 3', { timeout: 30_000 })
  const lines = await read()
  // 替身每句合成 2 秒，句间留 0.3 秒。
  expect(lines.map((line) => [line.start, line.end, line.state])).toEqual([
    [0, 2, 'ready'],
    [2.3, 4.3, 'ready'],
    [4.6, 6.6, 'ready'],
  ])
  await expect(page.getByTestId(`line-time-${lines[1]!.id}`)).toHaveText('0:02.3')

  // 第二句静音：它按文字估一段位置，第三句跟着它重新排。
  await page.getByTestId(`line-row-${lines[1]!.id}`).click()
  await expect(page.getByTestId('line-voice-option-convert')).toHaveCount(0)
  await page.getByTestId('line-voice-option-silent').click()
  await expect(page.getByTestId(`line-status-${lines[1]!.id}`)).toContainText('无需生成')
  const after = await read()
  expect(after[1]!.estimated).toBe(true)
  expect(after[2]!.start).toBeCloseTo(after[1]!.end + 0.3, 2)

  await page.getByTestId('export-primary').click()
  await page.getByTestId('export-start').click()
  await expect.poll(async () => (await api('GET', `/api/dubbings/${scriptProject.id}/exports`)).body[0]?.status, { timeout: 30_000 }).toBe('succeeded')
  const record = (await api('GET', `/api/dubbings/${scriptProject.id}/exports`)).body[0]
  await expect(page.getByTestId(`export-audio-${record.id}`)).toBeVisible()
  await expect(page.getByTestId(`export-video-${record.id}`)).toHaveCount(0)
  const paths: Record<string, string> = {}
  for (const kind of ['audio', 'subtitle']) {
    const reply = await api('GET', `/api/dubbings/${scriptProject.id}/exports/${record.id}/download?kind=${kind}`)
    expect(reply.status).toBe(200)
    paths[kind] = join(tmpdir(), `cyrano-e2e-script-${record.id}.${kind === 'audio' ? 'wav' : 'srt'}`)
    writeFileSync(paths[kind]!, reply.body)
  }
  const finalDetail = (await api('GET', `/api/dubbings/${scriptProject.id}`)).body
  expect(Math.abs(secondsOf(paths.audio!) - finalDetail.duration)).toBeLessThan(0.5)
  expect(readFileSync(paths.subtitle!, 'utf8')).toContain('清晨的雨还没有停。')
})
