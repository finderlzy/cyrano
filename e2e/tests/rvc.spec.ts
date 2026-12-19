import { expect, test, type Page } from '@playwright/test'
import { createCharacter, openStep, selectCharacter, selectedCharacterId } from '../character-page'

// RVC 引擎的端到端：在角色页“模型”里 RVC 那一块导入外部模型、用角色数据集训练、选音高算法试变声并取回等长的音频。
// 数据集经接口备好（只做切片，不校对、不识别文本，RVC 不要求）；数据集界面在训练的端到端里测过。
// RVC 和清洗脚本是替身：替身变声把输入原样当输出，所以输出时长等于输入；真实 RVC 的验证见 e2e/rvc-real.ts。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3115}`
const CONTROL = 'http://127.0.0.1:3116'
const control = async (path: string) => (await fetch(`${CONTROL}${path}`)).json()

async function api(method: string, path: string, body?: unknown) {
  const isForm = body instanceof FormData
  const response = await fetch(`${BACKEND}${path}`, {
    method,
    headers: body === undefined || isForm ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any, type }
}

async function waitTask(id: number) {
  for (;;) {
    const task = (await api('GET', `/api/tasks/${id}`)).body
    if (task.status !== 'queued' && task.status !== 'running') return task
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** WAV 的时长：数据块字节数 ÷ 每秒字节数。 */
function wavSeconds(data: Buffer): number {
  const byteRate = data.readUInt32LE(28)
  let offset = 12
  while (offset < data.length) {
    const id = data.toString('ascii', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    if (id === 'data') return size / byteRate
    offset += 8 + size
  }
  throw new Error('WAV 里没有数据块')
}

let fixtures: {
  material: string
  input: string
  lowInput: string
  model: string
  index: string
  unsupported: string
  clipA: string
  clipB: string
}
let character: { id: number }
let datasetVersion: string

/** 打开角色页，选中一色，展开模型这一步。 */
async function openRvc(page: Page) {
  await page.goto('/characters')
  await selectCharacter(page, '一色')
  await openStep(page, 'model')
  await expect(page.getByTestId('rvc-block')).toBeVisible()
  await expect(page.getByTestId('trial-loading')).toHaveCount(0)
  if (await page.getByTestId('rvc-trial-change').count()) await page.getByTestId('rvc-trial-change').click()
}

/** 展开试变声区里的“音高设置”。 */
async function openPitch(page: Page) {
  const details = page.getByTestId('trial-rvc').locator('details')
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) await details.locator('summary').click()
}

/** 在 RVC 块里导入一个模型，等对话框关掉。 */
async function importRvc(page: Page, name: string, files: { weights: string; index?: string }) {
  await page.getByTestId('rvc-import-open').click()
  await page.getByTestId('rvc-import-name').fill(name)
  await page.getByTestId('rvc-import-file-weights').setInputFiles(files.weights)
  if (files.index) await page.getByTestId('rvc-import-file-index').setInputFiles(files.index)
  await page.getByTestId('rvc-import-confirm').click()
  await expect(page.getByTestId('rvc-import-dialog')).toHaveCount(0)
}

test.beforeAll(async () => {
  fixtures = await control('/fixtures')
  character = (await api('POST', '/api/characters', { name: '一色', language: 'ja' })).body
  const dataset = (await api('GET', `/api/datasets?characterId=${character.id}`)).body
  const form = new FormData()
  form.append('file', new Blob([await (await import('node:fs/promises')).readFile(fixtures.material)]), '角色素材.wav')
  expect((await api('POST', `/api/datasets/${dataset.id}/materials`, form)).status).toBe(201)
  const prep = await api('POST', `/api/datasets/${dataset.id}/preprocess`, {})
  expect((await waitTask(prep.body.taskId)).status).toBe('succeeded')
  const ready = (await api('GET', `/api/datasets?characterId=${character.id}`)).body
  expect(ready.keptSliceCount).toBe(3)
  datasetVersion = ready.version
})

test('变声模型就在角色页的模型这一步里（没有单独的 RVC 页）；三份环境的就绪情况在设置页分别显示', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('nav-rvc')).toHaveCount(0)
  await page.goto('/rvc')
  await expect(page).toHaveURL(/\/characters$/)
  await selectCharacter(page, '一色')
  await openStep(page, 'model')
  await expect(page.getByTestId('rvc-block').locator('h4')).toContainText('RVC')
  await expect(page.getByTestId('rvc-block').getByTestId('voice-mark-conversion')).toHaveText('变声')
  await page.goto('/settings')
  for (const name of ['cleaning', 'gsv', 'rvc']) {
    await expect(page.getByTestId(`env-ready-${name}`)).toHaveAttribute('data-available', 'true')
  }
})

test('导入已清洗好的音频（给变声用）：直接成为已校对的切片，不识别、不校对就能训练变声；训练做完时模型这一步保持展开，刷新后收起', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '二色', '日语')
  const id = await selectedCharacterId(page)
  await page.getByTestId('import-material-open').click()
  await page.getByTestId('import-material-purpose-conversion').check()
  await expect(page.getByTestId('import-material-dialog').getByTestId('voice-mark-conversion')).toBeVisible()
  await page.getByTestId('import-material-files').setInputFiles([fixtures.clipA, fixtures.clipB])
  await expect(page.getByTestId('import-material-list')).toContainText('干净的另一句.wav')
  await page.getByTestId('import-material-confirm').click()
  await expect(page.getByTestId('import-material-dialog')).toHaveCount(0)

  // 版本号第二段加 1；两段切片都是已校对、没有文本，清洗校对这一步直接算完成。
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.0')
  const dataset = (await api('GET', `/api/datasets?characterId=${id}`)).body
  expect(dataset).toMatchObject({ sliceCount: 2, keptSliceCount: 2, unreviewedCount: 0, pendingMaterialCount: 0 })
  const slices = (await api('GET', `/api/datasets/${dataset.id}/slices`)).body.items
  expect(slices.map((slice: { text: string; reviewed: boolean }) => [slice.text, slice.reviewed])).toEqual([['', true], ['', true]])
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'done')
  await expect(page.getByTestId('preprocess-start')).toHaveCount(0)

  // 变声直接训练。
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'active')
  await openStep(page, 'model')
  await page.getByTestId('train-rvc-open').click()
  await page.getByTestId('rvc-training-name').fill('二色 RVC')
  await page.getByTestId('rvc-training-epochs').fill('2')
  await page.getByTestId('rvc-training-submit').click()
  await expect(page.getByTestId('rvc-training-form')).toHaveCount(0)
  const trainings = async () => (await api('GET', `/api/rvc/trainings?characterId=${id}`)).body
  await expect.poll(async () => (await trainings())[0]?.status, { timeout: 20_000 }).toBe('succeeded')
  expect((await trainings())[0].sliceIds).toHaveLength(2)
  // 做完时用户正看着模型这一步：保持展开，模型表里有了这个模型。
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'done')
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-expanded', 'true')
  await expect(page.getByTestId(`rvc-model-${(await trainings())[0].modelId}`)).toBeVisible()

  // 没有文本的切片不能训练 TTS：后端拦下，页面上把原因写在对话框里。
  await page.getByTestId('train-gsv-open').click()
  await page.getByTestId('training-model-name').fill('不该成功')
  await page.getByTestId('training-submit').click()
  await expect(page.getByTestId('training-error')).toContainText('文本为空')
  await page.getByTestId('training-cancel').click()

  // 刷新后按规则收起。
  await page.reload()
  await selectCharacter(page, '二色')
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-expanded', 'false')
})

test('导入外部模型：先列出选中的文件，确认后才导入；40 kHz v2 的 .pth 连同索引导入成功，不兼容的给出原因；第一个自动成为默认', async ({ page }) => {
  await openRvc(page)
  await page.getByTestId('rvc-import-open').click()
  await page.getByTestId('rvc-import-name').fill('外部模型')
  await page.getByTestId('rvc-import-file-weights').setInputFiles(fixtures.unsupported)
  await expect(page.getByTestId('rvc-import-list')).toContainText('32k 模型.pth')
  await page.getByTestId('rvc-import-confirm').click()
  await expect(page.getByTestId('rvc-import-error')).toContainText('40 kHz')

  await page.getByTestId('rvc-import-file-weights').setInputFiles(fixtures.model)
  await page.getByTestId('rvc-import-file-index').setInputFiles(fixtures.index)
  const list = page.getByTestId('rvc-import-list')
  await expect(list).toContainText('外部模型.pth')
  await expect(list).toContainText('外部模型.index')
  await expect(page.getByTestId('rvc-import-item-weights')).toContainText('权重文件')
  await expect(page.getByTestId('rvc-import-item-index')).toContainText('索引文件')
  // 确认之前什么都没导入。
  expect((await api('GET', `/api/rvc/models?characterId=${character.id}`)).body).toEqual([])
  await page.getByTestId('rvc-import-confirm').click()
  await expect(page.getByTestId('rvc-import-dialog')).toHaveCount(0)
  const models = (await api('GET', `/api/rvc/models?characterId=${character.id}`)).body
  expect(models).toHaveLength(1)
  expect(models[0]).toMatchObject({ name: '外部模型', source: 'imported', hasIndex: true, sampleRate: 40000, version: 2, params: null, isDefault: true })
  const row = page.getByTestId(`rvc-model-${models[0].id}`)
  await expect(row).toContainText('导入')
  await expect(row).toContainText('带索引')
  await expect(page.getByTestId(`rvc-model-default-${models[0].id}`)).toHaveText('默认')
})

test('训练：用未校对的切片训练，表里多一行显示进度，做完变成模型；模型记下参数、轮数、数据集版本和音高算法', async ({ page }) => {
  await openRvc(page)
  await page.getByTestId('train-rvc-open').click()
  await expect(page.getByTestId('rvc-training-info')).toContainText(`数据集版本 ${datasetVersion}`)
  await page.getByTestId('rvc-training-name').fill('一色 RVC')
  await page.getByTestId('rvc-training-epochs').fill('3')
  await page.getByTestId('rvc-training-batch').fill('2')
  await page.getByTestId('rvc-training-pitch').selectOption('harvest')
  await page.getByTestId('rvc-training-submit').click()
  await expect(page.getByTestId('rvc-training-form')).toHaveCount(0)

  const trainings = async () => (await api('GET', `/api/rvc/trainings?characterId=${character.id}`)).body
  await expect.poll(async () => (await trainings())[0]?.status, { timeout: 20_000 }).toBe('succeeded')
  const [training] = await trainings()
  expect(training).toMatchObject({ datasetVersion, params: { epochs: 3, batchSize: 2, pitchMethod: 'harvest' } })
  expect(training.sliceIds).toHaveLength(3)
  const model = (await api('GET', `/api/rvc/models/${training.modelId}`)).body
  expect(model).toMatchObject({
    name: '一色 RVC',
    source: 'trained',
    trainingId: training.id,
    datasetVersion,
    epochs: 3,
    pitchMethod: 'harvest',
    hasIndex: true,
    isDefault: false,
  })
  // 训练中的那一行让位给模型表里的这一行，写着基于的数据集版本。
  const row = page.getByTestId(`rvc-model-${model.id}`)
  await expect(row).toBeVisible()
  await expect(row).toContainText('训练')
  await expect(page.getByTestId(`rvc-model-dataset-version-${model.id}`)).toHaveText(`基于 ${datasetVersion}`)
  await expect(page.getByTestId(`rvc-training-${training.id}`)).toHaveCount(0)
  // 训练数据是 220 Hz 左右的音，模型记下音高中位数；导入的模型没有。
  expect(model.pitchMedian).toBeGreaterThan(200)
  expect(model.pitchMedian).toBeLessThan(240)

  // 计算容器跑的脚本拿到的都是工作区里的路径，不是宿主的用户数据目录。
  const audit = await control('/audit')
  expect(JSON.stringify(audit.entries)).not.toContain(audit.dataDir)
})

test('模型表：改名；设为默认后标记移到它身上', async ({ page }) => {
  const models = (await api('GET', `/api/rvc/models?characterId=${character.id}`)).body as Array<{ id: number; name: string; isDefault: boolean }>
  const trained = models.find((model) => model.name === '一色 RVC')!
  const imported = models.find((model) => model.name === '外部模型')!
  await openRvc(page)
  await page.getByTestId(`rvc-model-menu-${trained.id}`).click()
  await page.getByTestId(`rvc-model-edit-${trained.id}`).click()
  await page.getByTestId(`rvc-model-name-input-${trained.id}`).fill('一色 RVC（改名）')
  await page.getByTestId(`rvc-model-name-save-${trained.id}`).click()
  await expect(page.getByTestId(`rvc-model-name-${trained.id}`)).toHaveText('一色 RVC（改名）')
  expect((await api('GET', `/api/rvc/models/${trained.id}`)).body.name).toBe('一色 RVC（改名）')

  await page.getByTestId(`rvc-model-menu-${trained.id}`).click()
  await page.getByTestId(`rvc-model-set-default-${trained.id}`).click()
  await expect(page.getByTestId(`rvc-model-default-${trained.id}`)).toBeVisible()
  await expect(page.getByTestId(`rvc-model-default-${imported.id}`)).toHaveCount(0)
  expect((await api('GET', `/api/rvc/models/${trained.id}`)).body.isDefault).toBe(true)
  expect((await api('GET', `/api/rvc/models/${imported.id}`)).body.isDefault).toBe(false)
  // 改回原名，后面的测试按原名找。
  await page.getByTestId(`rvc-model-menu-${trained.id}`).click()
  await page.getByTestId(`rvc-model-edit-${trained.id}`).click()
  await page.getByTestId(`rvc-model-name-input-${trained.id}`).fill('一色 RVC')
  await page.getByTestId(`rvc-model-name-save-${trained.id}`).click()
  await expect(page.getByTestId(`rvc-model-name-${trained.id}`)).toHaveText('一色 RVC')
})

test('试变声：选模型和音高算法，上传录音，取回时长相同的音频', async ({ page }) => {
  const models = (await api('GET', `/api/rvc/models?characterId=${character.id}`)).body as Array<{ id: number; name: string }>
  const trained = models.find((model) => model.name === '一色 RVC')!
  await openRvc(page)
  await expect(page.getByTestId('rvc-inference-model')).toHaveValue(String(trained.id))
  await openPitch(page)
  await expect(page.getByTestId('rvc-inference-pitch')).toHaveValue('rmvpe')
  await expect(page.getByTestId('rvc-inference-submit')).toBeEnabled()
  await page.getByTestId('rvc-inference-file').setInputFiles(fixtures.input)
  await expect(page.getByTestId('rvc-inference-file-name')).toHaveText('要变声的录音.wav')
  await page.getByTestId('rvc-inference-submit').click()
  await expect(page.getByTestId('rvc-output-audio')).toBeVisible({ timeout: 20_000 })

  const records = (await api('GET', `/api/rvc/inferences?characterId=${character.id}`)).body.items
  expect(records[0]).toMatchObject({ modelId: trained.id, pitchMethod: 'rmvpe', status: 'succeeded', inputName: '要变声的录音.wav' })
  const audio = await api('GET', `/api/rvc/inferences/${records[0].id}/audio`)
  expect(audio.type).toContain('audio/wav')
  expect(Math.abs(wavSeconds(audio.body) - records[0].duration)).toBeLessThan(0.02)

  // 换用导入的模型和 harvest 再变声一次。
  const imported = models.find((model) => model.name === '外部模型')!
  await page.getByTestId('rvc-inference-model').selectOption(String(imported.id))
  await page.getByTestId('rvc-inference-pitch').selectOption('harvest')
  await page.getByTestId('rvc-inference-submit').click()
  const ofImported = async () =>
    ((await api('GET', `/api/rvc/inferences?characterId=${character.id}`)).body.items as Array<any>).find(
      (item) => item.modelId === imported.id,
    )
  await expect.poll(async () => (await ofImported())?.status, { timeout: 20_000 }).toBe('succeeded')
  expect(await ofImported()).toMatchObject({ modelId: imported.id, pitchMethod: 'harvest' })
})

test('点模型表某一行的“试听”：用那个模型把已选的音频变声一遍；还没选音频先提示上传', async ({ page }) => {
  const models = (await api('GET', `/api/rvc/models?characterId=${character.id}`)).body as Array<{ id: number; name: string }>
  const trained = models.find((model) => model.name === '一色 RVC')!
  await openRvc(page)
  await page.getByTestId(`rvc-model-listen-${trained.id}`).click()
  await expect(page.getByTestId('rvc-trial-error')).toContainText('先上传一段音频')
  const count = async () => (await api('GET', `/api/rvc/inferences?characterId=${character.id}`)).body.total as number
  const before = await count()
  await page.getByTestId('rvc-inference-file').setInputFiles(fixtures.input)
  await page.getByTestId(`rvc-model-listen-${trained.id}`).click()
  await expect.poll(count).toBe(before + 1)
  await expect(page.getByTestId('rvc-output-audio')).toBeVisible({ timeout: 20_000 })
})

test('变调：留空按建议值，手填按手填的，页面上看得到实际值、建议值和两个中位数', async ({ page }) => {
  const models = (await api('GET', `/api/rvc/models?characterId=${character.id}`)).body as Array<{ id: number; name: string }>
  const trained = models.find((model) => model.name === '一色 RVC')!
  const imported = models.find((model) => model.name === '外部模型')!
  await openRvc(page)
  await openPitch(page)
  const records = async () => (await api('GET', `/api/rvc/inferences?characterId=${character.id}`)).body.items as Array<any>
  const latest = async (name: string) => (await records()).find((item) => item.inputName === name && item.modelId === trained.id)

  // 导入的模型没有音高记录，提示说没有建议值。
  await page.getByTestId('rvc-inference-model').selectOption(String(imported.id))
  await expect(page.getByTestId('rvc-inference-shift-hint')).toContainText('没有建议值')

  // 留空：输入低一个八度，建议升 12 个半音，页面上先说明会自动取值。
  await page.getByTestId('rvc-inference-model').selectOption(String(trained.id))
  await expect(page.getByTestId('rvc-inference-shift')).toHaveValue('')
  await expect(page.getByTestId('rvc-inference-shift-hint')).toContainText('自动取建议变调')
  await page.getByTestId('rvc-inference-file').setInputFiles(fixtures.lowInput)
  await page.getByTestId('rvc-inference-submit').click()
  await expect.poll(async () => (await latest('低音录音.wav'))?.status, { timeout: 20_000 }).toBe('succeeded')
  const auto = await latest('低音录音.wav')
  expect(auto).toMatchObject({ pitchShiftAuto: true, pitchShift: 12, suggestedPitchShift: 12 })
  expect(auto.inputPitchMedian).toBeGreaterThan(100)
  expect(auto.inputPitchMedian).toBeLessThan(120)
  const summary = page.getByTestId('rvc-inference-pitch-summary')
  await expect(summary).toContainText('变调 +12（自动，建议 +12')
  await expect(summary).toContainText('输入 110 Hz')

  // 沿用此变调：把记录里的值填进变调框，再改成手填的值。
  await page.getByTestId('rvc-inference-reuse').click()
  await expect(page.getByTestId('rvc-inference-shift')).toHaveValue('12')
  await page.getByTestId('rvc-inference-shift').fill('-3')
  await expect(page.getByTestId('rvc-inference-shift-hint')).toContainText('按填的变调 -3')
  await page.getByTestId('rvc-inference-submit').click()
  await expect
    .poll(async () => (await records()).filter((item) => item.inputName === '低音录音.wav' && item.status === 'succeeded').length, { timeout: 20_000 })
    .toBe(2)
  const manual = (await records()).find((item) => item.pitchShiftAuto === false)
  expect(manual).toMatchObject({ pitchShift: -3, suggestedPitchShift: 12 })
  await expect(page.getByTestId('rvc-inference-pitch-summary')).toContainText('变调 -3（手填，建议 +12')

  // 范围外的值被接口拒绝，页面给出错误。
  await page.getByTestId('rvc-inference-shift').fill('30')
  await page.getByTestId('rvc-inference-submit').click()
  await expect(page.getByTestId('rvc-trial-error')).toContainText('-24')
})

test('删除：确认后模型没了，变声记录和音频还在', async ({ page }) => {
  const models = (await api('GET', `/api/rvc/models?characterId=${character.id}`)).body as Array<{ id: number; name: string }>
  const imported = models.find((model) => model.name === '外部模型')!
  await openRvc(page)
  await page.getByTestId(`rvc-model-menu-${imported.id}`).click()
  await page.getByTestId(`rvc-model-delete-${imported.id}`).click()
  await page.getByTestId('rvc-model-delete-dialog').getByText('取消').click()
  await expect(page.getByTestId(`rvc-model-${imported.id}`)).toBeVisible()
  await page.getByTestId(`rvc-model-menu-${imported.id}`).click()
  await page.getByTestId(`rvc-model-delete-${imported.id}`).click()
  await page.getByTestId('rvc-model-delete-confirm').click()
  await expect(page.getByTestId(`rvc-model-${imported.id}`)).toHaveCount(0)
  const records = (await api('GET', `/api/rvc/inferences?characterId=${character.id}`)).body.items
  const own = records.find((item: { modelId: number }) => item.modelId === imported.id)
  expect((await api('GET', `/api/rvc/inferences/${own.id}/audio`)).status).toBe(200)
})

test('关掉 RVC 的训练和推理插件：对应的按钮、试变声区消失，模型表还在；关掉 RVC 模型插件：这一块整个消失，模型这一步只剩 GSV；开回来又有了', async ({ page }) => {
  const setPlugin = async (name: string, enabled: boolean, confirm = false) => {
    await page.goto('/settings')
    const row = page.getByTestId(`plugin-row-${name}`)
    await page.getByTestId(`plugin-toggle-${name}`).click()
    if (confirm) await page.getByTestId('confirm-disable').click()
    await expect(row).toContainText(enabled ? '运行中' : '已关闭')
  }
  await setPlugin('rvc-training', false)
  await setPlugin('rvc-inference', false)
  await openRvc(page)
  await expect(page.getByTestId('train-rvc-open')).toHaveCount(0)
  await expect(page.getByTestId('trial-rvc')).toHaveCount(0)
  await expect(page.getByTestId('rvc-import-open')).toBeVisible()
  await setPlugin('rvc-training', true)
  await setPlugin('rvc-inference', true)
  await openRvc(page)
  await expect(page.getByTestId('train-rvc-open')).toBeVisible()
  await expect(page.getByTestId('trial-rvc')).toBeVisible()

  // 关掉 RVC 模型插件，训练和推理跟着停下。
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-rvc-model').click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('RVC 训练')
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-rvc-model')).toContainText('已关闭')
  await page.goto('/characters')
  await selectCharacter(page, '一色')
  await openStep(page, 'model')
  await expect(page.getByTestId('rvc-block')).toHaveCount(0)
  await expect(page.getByTestId('gsv-block')).toBeVisible()
  await expect(page.getByTestId(`character-status-${character.id}`)).not.toContainText('变声')

  await setPlugin('rvc-model', true)
  await setPlugin('rvc-training', true)
  await setPlugin('rvc-inference', true)
  await openRvc(page)
  // 数据原样保留，开回来模型还在。
  await expect(page.getByTestId('rvc-models')).toContainText('一色 RVC')
  await expect(page.getByTestId('trial-rvc')).toBeVisible()
})
