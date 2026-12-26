import { expectTransferredWeights } from '../transfer'
import { createCharacter, openStep, restorePlugins, selectCharacter, selectedCharacterId } from '../character-page'
import { expect, test, type Page } from '@playwright/test'

// 新用户从空状态出发：在角色页上建角色 → 上传素材 → 清洗 → 校对 → 训练出 GSV 模型，并试听。
// 数据集与训练的端到端：从原始音频训练出模型并自动登记，两种底模各跑通一次；
// 训练之后往数据集里加新素材，只清洗新素材，版本号第二段加 1，旧模型旁标出基于的旧版本号；
// 关掉去混响插件后流水线跳过这一步。
// 整条链都在角色页上做：素材 → 清洗校对 → 模型（训练、自动登记）→ 试听。
// GSV 和清洗脚本是替身：替身按真实脚本的约定切片、识别、产出特征和权重；真实 GSV 的验证见 e2e/training-real.ts。
test.describe.configure({ mode: 'serial' })

const BACKEND = `http://127.0.0.1:${process.env.CYRANO_E2E_PORT ?? 3111}`
const CONTROL = 'http://127.0.0.1:3112'
const control = async (path: string, body?: unknown) =>
  (await fetch(`${CONTROL}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) })).json()

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${BACKEND}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any }
}

let fixtures: { material: string; second: string; video: string; clipA: string; clipB: string; long: string }
let characterId: number
let datasetId: number

/** 角色唯一的一份数据集。 */
async function currentDataset() {
  return (await api('GET', `/api/datasets?characterId=${characterId}`)).body as {
    id: number
    status: string
    taskId: number
    version: string
  }
}

/** 点了“开始清洗”之后，等数据集换上新任务再读它的编号：请求还在路上时读到的是上一次的。 */
async function startedTaskId(page: Page, before: number | null): Promise<number> {
  await page.getByTestId('step-action-separate').click()
  await expect.poll(async () => (await currentDataset()).taskId).not.toBe(before)
  return (await currentDataset()).taskId
}

async function openCharacter(page: Page) {
  await page.goto('/characters')
  await selectCharacter(page, '小明')
  await expect(page.getByTestId('character-steps')).toBeVisible()
}

async function setPlugin(page: Page, name: string, enabled: boolean) {
  await page.goto('/settings')
  const row = page.getByTestId(`plugin-row-${name}`)
  await page.getByTestId(`plugin-toggle-${name}`).click()
  await expect(row).toContainText(enabled ? '运行中' : '已关闭')
}

test.beforeAll(async () => {
  fixtures = await control('/fixtures')
})

test('空状态建角色：角色页上只有素材一步可做，四步从上到下排好；训练、模型都在页面里，没有单独的训练页', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('character-empty')).toBeVisible()
  await createCharacter(page, '小明')
  characterId = await selectedCharacterId(page)
  await expect(page.getByTestId('nav-training')).toHaveCount(0)
  // 建角色时数据集一起建好：1.0.0，空的。
  await expect(page.getByTestId('step-material')).toHaveAttribute('data-expanded', 'true')
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.0.0')
  await expect(page.getByTestId('dataset-summary')).toContainText('素材 0 份')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'blocked')
  datasetId = (await currentDataset()).id
  // 旧的训练页没有了。
  await page.goto('/training')
  await expect(page).toHaveURL(/\/characters$/)
})

test('上传素材（音频和视频，一次上传算一次新增）、删素材；清洗前四步排成一排，每块只有一个“做这一步”按钮', async ({ page }) => {
  await openCharacter(page)
  await page.getByTestId('material-upload').setInputFiles([fixtures.material, fixtures.video])
  await expect(page.getByTestId('materials')).toContainText('第一集.wav')
  await expect(page.getByTestId('materials')).toContainText('第三集.mkv')
  await expect(page.getByTestId('dataset-summary')).toContainText('素材 2 份（2 份没清洗）')
  // 新建 1.0.0，新增素材第二段加 1。
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.0')
  // 素材一收成摘要，清洗校对成了当前一步。
  await expect(page.getByTestId('step-material')).toHaveAttribute('data-state', 'done')

  // 视频不要了：清洗前可以删素材，第三段加 1。
  const materials = (await api('GET', `/api/datasets/${datasetId}/materials`)).body
  await openStep(page, 'material')
  await page.getByTestId(`material-delete-${materials[1].id}`).click()
  await expect(page.getByTestId('dataset-summary')).toContainText('素材 1 份')
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.1')

  await openStep(page, 'clean')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'active')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-expanded', 'true')
  // 还没开始清洗：四步排成一排，每块只有名字、状态和一个“做这一步”按钮；第一个该做的块是主按钮。
  await expect(page.getByTestId('preprocess-steps')).toBeVisible()
  await expect(page.getByTestId('step-choices')).toHaveCount(0)
  for (const id of ['separate', 'dereverb', 'slice', 'asr']) {
    await expect(page.getByTestId(`step-state-${id}`)).toHaveText('未开始')
    await expect(page.getByTestId(`step-action-${id}`)).toHaveText('做这一步')
  }
  await expect(page.getByTestId('step-action-separate')).toHaveClass(/button-primary/)
  await expect(page.getByTestId('step-action-slice')).not.toHaveClass(/button-primary/)
  // 素材整体更换、新增、删除都在素材这一步里。
  await openStep(page, 'material')
  await expect(page.getByTestId('material-replace')).toBeAttached()
  await expect(page.getByTestId('material-upload')).toBeAttached()
})

test('清洗：各步状态、任务进度就地显示，做完得到没校对的切片，列出切片和质检提示；版本号不变', async ({ page }) => {
  await control('/fake', { asrTexts: ['第一句话说得很好', '', '第三句话也不错'] })
  await openCharacter(page)
  const taskId = await startedTaskId(page, (await currentDataset()).taskId)
  await expect(page.getByTestId(`task-${taskId}`)).toBeVisible()
  await expect(page.getByTestId('dataset-summary')).toContainText('3 段没校对')
  const task = (await api('GET', `/api/tasks/${taskId}`)).body
  expect(task.steps.map((step: { id: string }) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
  // 清洗完成后流程卡片收起；这一步成了“进行中”（还有切片没校对）。
  await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status).toBe('succeeded')
  for (const id of ['separate', 'dereverb', 'slice', 'asr']) await expect(page.getByTestId(`step-state-${id}`)).toHaveText('完成')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'active')
  await expect(page.getByTestId('slices-total')).toContainText('共 3 段')
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.1')
  const slices = (await api('GET', `/api/datasets/${datasetId}/slices`)).body.items
  await expect(page.getByTestId(`slice-hints-${slices[1].id}`)).toContainText('文本为空')
  await control('/fake', { asrTexts: null })
})

test('校对：改识别文本、按切片批量剔除别的角色、按质检提示筛选；文本为空的没处理时不能确认完成', async ({ page }) => {
  await openCharacter(page)
  const slices = (await api('GET', `/api/datasets/${datasetId}/slices`)).body.items
  await page.getByTestId('review-complete').click()
  await expect(page.getByTestId('review-error')).toContainText('文本为空')

  await page.getByTestId(`slice-text-${slices[1].id}`).fill('补上的第二句话')
  await page.getByTestId(`slice-text-${slices[1].id}`).press('Tab')
  await expect(page.getByTestId(`slice-hints-${slices[1].id}`)).not.toContainText('文本为空')

  await page.getByTestId(`slice-exclude-${slices[2].id}`).click()
  await expect(page.getByTestId(`slice-exclude-${slices[2].id}`)).toHaveText('恢复')
  await expect(page.getByTestId('dataset-summary')).toContainText('切片 2/3 段')

  await page.getByTestId('slices-filter').selectOption('excluded')
  await expect(page.getByTestId('slices-total')).toContainText('共 1 段')
  await page.getByTestId('slices-filter').selectOption('all')

  // 批量：全选剔除，再把前两段恢复，回到只剔除第三段的样子。
  for (const slice of slices) await page.getByTestId(`slice-select-${slice.id}`).check()
  await page.getByTestId('slices-exclude-selected').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('切片 0/3 段')
  await page.getByTestId(`slice-select-${slices[0].id}`).check()
  await page.getByTestId(`slice-select-${slices[1].id}`).check()
  await page.getByTestId('slices-restore-selected').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('切片 2/3 段')

  await page.getByTestId('review-complete').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('0 段没校对')
  // 校对完，当前一步移到参考音频。
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'done')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-expanded', 'false')
  await expect(page.getByTestId('step-reference')).toHaveAttribute('data-expanded', 'true')
  // 校对不改版本号。
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.1')
  const done = (await api('GET', `/api/datasets/${datasetId}/slices?excluded=false`)).body.items
  expect(done.map((item: { text: string }) => item.text)).toEqual(['第一句话说得很好', '补上的第二句话'])
})

test('已校对的切片登记为参考音频：到参考音频这一步里从切片里挑', async ({ page }) => {
  await openCharacter(page)
  await openStep(page, 'reference')
  const [first] = (await api('GET', `/api/datasets/${datasetId}/slices?reviewed=true&excluded=false`)).body.items
  await page.getByTestId('reference-pick-open').click()
  await expect(page.getByTestId(`reference-pick-${first.id}`)).toContainText(first.text)
  await page.getByTestId(`reference-use-${first.id}`).click()
  await expect(page.getByTestId('reference-pick-dialog')).toHaveCount(0)
  await expect(page.getByTestId('reference-count')).toHaveText('共 1 条')
  const references = (await api('GET', `/api/gsv/references?characterId=${characterId}`)).body
  expect(references).toEqual([expect.objectContaining({ source: 'slice', sliceId: first.id, text: first.text })])
  await expect(page.getByTestId('step-reference')).toHaveAttribute('data-state', 'done')
})

/** 在角色页的模型步骤里发起一次 GSV 训练，等到成功、模型登记进表，返回训练记录。 */
async function trainOnPage(page: Page, baseModel: 'v2Pro' | 'v2ProPlus', modelName: string) {
  await openCharacter(page)
  await openStep(page, 'model')
  await expect(page.getByTestId('train-gsv-open')).toBeEnabled()
  await page.getByTestId('train-gsv-open').click()
  await expect(page.getByTestId('training-dataset-info')).toBeVisible()
  await page.getByTestId('training-base-model').selectOption(baseModel)
  await page.getByTestId('training-model-name').fill(modelName)
  await page.getByTestId('training-params').locator('summary').click()
  await page.getByTestId('training-param-sovitsEpochs').fill('3')
  await page.getByTestId('training-param-gptEpochs').fill('3')
  await page.getByTestId('training-submit').click()
  await expect(page.getByTestId('training-form')).toHaveCount(0)
  await expect.poll(async () => (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body.length).toBeGreaterThan(0)
  const training = (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body.at(-1)
  expect(training).toMatchObject({ baseModel, modelName, params: { sovitsEpochs: 3, gptEpochs: 3, batchSize: 4 } })
  // 训练成功后模型自动登记，模型表里出现这个模型，正在训练的那一行让位给它。
  await expect.poll(async () => (await api('GET', `/api/gsv/trainings/${training.id}`)).body.modelId, { timeout: 30_000 }).not.toBeNull()
  const done = (await api('GET', `/api/gsv/trainings/${training.id}`)).body as { id: number; modelId: number }
  // 模型有了，这一步就做完了，收成一行摘要；点开能看到新模型。
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'done')
  await openStep(page, 'model')
  await expect(page.getByTestId(`gsv-model-${done.modelId}`)).toBeVisible()
  await expect(page.getByTestId(`gsv-model-name-${done.modelId}`)).toHaveText(modelName)
  await expect(page.getByTestId(`training-item-${training.id}`)).toHaveCount(0)
  return done
}

test('训练中：模型表里多一行显示进度，摘要和角色列表写“训练中”；做完后这一行变成模型', async ({ page }) => {
  await control('/fake', { epochMs: 500 })
  await openCharacter(page)
  await openStep(page, 'model')
  await page.getByTestId('train-gsv-open').click()
  await page.getByTestId('training-model-name').fill('慢一点的')
  await page.getByTestId('training-params').locator('summary').click()
  await page.getByTestId('training-param-sovitsEpochs').fill('2')
  await page.getByTestId('training-param-gptEpochs').fill('2')
  await page.getByTestId('training-submit').click()
  const training = (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body.at(-1)
  const row = page.getByTestId(`training-item-${training.id}`)
  await expect(row).toBeVisible()
  await expect(row).toContainText('慢一点的')
  await expect(page.getByTestId(`task-${training.taskId}`)).toBeVisible()
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'active')
  // 做完：行没了，模型表里有了这个模型。
  await expect.poll(async () => (await api('GET', `/api/gsv/trainings/${training.id}`)).body.modelId, { timeout: 30_000 }).not.toBeNull()
  await expect(row).toHaveCount(0)
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'done')
  // 训练做完时用户正看着模型这一步：保持显示，不跟着当前一步跳走。
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-expanded', 'true')
  await control('/fake', { epochMs: 30 })
  // 重新进来：都做完了，默认回到第一步，模型这一步不展开。
  await openCharacter(page)
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-expanded', 'false')
})

/** 在试用区用指定的模型合成一句，确认合成时装着的正是这个模型的权重。 */
async function synthesizeWith(page: Page, modelId: number) {
  await openCharacter(page)
  await openStep(page, 'model')
  await page.getByTestId('trial-change').click()
  await page.getByTestId('trial-model').selectOption(String(modelId))
  await page.getByTestId('trial-text').fill('用新训练的模型说话。')
  await page.getByTestId('trial-submit').click()
  await expect(page.getByTestId('inference-result-audio')).toBeVisible({ timeout: 15_000 })
  const record = (await api('GET', `/api/gsv/inferences?characterId=${characterId}&size=1`)).body.items[0]
  expect(record.modelId).toBe(modelId)
  const audio = (await api('GET', `/api/gsv/inferences/${record.id}/audio`)).body as Buffer
  const used = JSON.parse(audio.subarray(4).toString())
  expectTransferredWeights(used, await control(`/model?id=${modelId}`))
}

test('v2Pro：训练 → 自动登记模型（带模型版本和底模）→ 在试用区用新模型合成', async ({ page }) => {
  const training = await trainOnPage(page, 'v2Pro', '小明-专业版')
  const models = (await api('GET', `/api/gsv/models?characterId=${characterId}`)).body
  expect(models).toContainEqual(
    expect.objectContaining({
      id: training.modelId,
      name: '小明-专业版',
      version: 'v2Pro',
      baseModel: 'v2Pro',
      source: 'trained',
      trainingId: training.id,
      datasetVersion: '1.1.1',
    }),
  )
  // 模型表里写着基于的数据集版本；角色的第一个模型是默认。
  await expect(page.getByTestId(`gsv-model-dataset-version-${training.modelId}`)).toHaveText('基于 1.1.1')
  await synthesizeWith(page, training.modelId)
})

test('v2ProPlus：同一份数据集换底模再训一次，同样自动登记并能合成', async ({ page }) => {
  const training = await trainOnPage(page, 'v2ProPlus', '小明-加强版')
  const model = (await api('GET', `/api/gsv/models?characterId=${characterId}`)).body.find((item: { id: number }) => item.id === training.modelId)
  expect(model).toMatchObject({ version: 'v2ProPlus', baseModel: 'v2ProPlus', source: 'trained' })
  await synthesizeWith(page, training.modelId)
})

test('训练之后加新素材：版本号第二段加 1，只清洗新素材，已有切片不动；旧模型标出“基于 1.1.1，当前 1.2.0”；新切片没校对时不能训练', async ({ page }) => {
  const oldSlices = (await api('GET', `/api/datasets/${datasetId}/slices?size=100`)).body.items
  const oldModels = (await api('GET', `/api/gsv/models?characterId=${characterId}`)).body
  expect(oldModels.length).toBeGreaterThanOrEqual(2)

  await openCharacter(page)
  await openStep(page, 'material')
  await page.getByTestId('material-upload').setInputFiles(fixtures.second)
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.2.0')
  await expect(page.getByTestId('dataset-summary')).toContainText('素材 2 份（1 份没清洗）')
  const materials = (await api('GET', `/api/datasets/${datasetId}/materials`)).body
  await expect(page.getByTestId(`material-mark-${materials[0].id}`)).toHaveCount(0)
  await expect(page.getByTestId(`material-mark-${materials[1].id}`)).toHaveText('没清洗')
  // 追加素材后，清洗校对重新成为当前一步，模型已经有了不受影响。
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'active')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-expanded', 'true')
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'done')

  const before = (await control('/calls')).filter((script: string) => script === 'separate.py').length
  await page.getByTestId('step-action-separate').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('2 段没校对')
  await expect(page.getByTestId('dataset-summary')).toContainText('（0 份没清洗）')
  // 清洗脚本只为新素材跑了一次；旧的切片原样没动，新的接在后面；版本号仍是 1.2.0。
  const after = (await control('/calls')).filter((script: string) => script === 'separate.py').length
  expect(after - before).toBe(1)
  const slices = (await api('GET', `/api/datasets/${datasetId}/slices?size=100`)).body.items
  expect(slices).toHaveLength(5)
  expect(slices.slice(0, 3)).toEqual(oldSlices)
  expect(slices.slice(3).every((slice: { reviewed: boolean }) => !slice.reviewed)).toBe(true)
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.2.0')
  await expect(page.getByTestId('slices-total')).toContainText('共 5 段')

  // 新切片还没校对：训练按钮照样能点，点了在卡片里写明缺什么，并给去校对的入口。
  await openStep(page, 'model')
  await page.getByTestId('train-gsv-open').click()
  await expect(page.getByTestId('train-gsv-blocker')).toContainText('还有 2 条切片没校对')
  await expect(page.getByTestId('train-gsv-go-clean')).toBeVisible()
  // 旧模型旁标出“基于 1.1.1，当前 1.2.0”。
  for (const model of oldModels) {
    await expect(page.getByTestId(`gsv-model-dataset-version-${model.id}`)).toHaveText('基于 1.1.1，当前 1.2.0')
  }

  // 校对完，重训：新模型基于 1.2.0，旧模型仍标着旧版本。
  await openStep(page, 'clean')
  await page.getByTestId('review-complete').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('0 段没校对')
  const training = await trainOnPage(page, 'v2Pro', '小明-新素材版')
  const trained = (await api('GET', `/api/gsv/trainings/${training.id}`)).body
  expect(trained).toMatchObject({ datasetVersion: '1.2.0' })
  // 第三段在校对时剔除了，所以 5 段里用了 4 段。
  expect(trained.sliceIds).toHaveLength(4)
  await expect(page.getByTestId(`gsv-model-dataset-version-${training.modelId}`)).toHaveText('基于 1.2.0')
  await expect(page.getByTestId(`gsv-model-dataset-version-${oldModels[0].id}`)).toHaveText('基于 1.1.1，当前 1.2.0')
})

test('训练期间数据集不能改（后端拦下，页面显示提示）；训练结束或取消后可以', async ({ page }) => {
  await control('/fake', { epochMs: 400 })
  await openCharacter(page)
  await openStep(page, 'model')
  await page.getByTestId('train-gsv-open').click()
  await page.getByTestId('training-model-name').fill('占用中')
  await page.getByTestId('training-submit').click()
  const training = (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body.at(-1)
  await expect(page.getByTestId(`training-item-${training.id}`)).toContainText('运行中')
  await openStep(page, 'material')
  await page.getByTestId('dataset-delete').click()
  await expect(page.getByTestId('dataset-detail-error')).toContainText('正被任务使用')
  await page.getByTestId(`task-cancel-${training.taskId}`).click()
  await expect(page.getByTestId(`task-status-${training.taskId}`)).toHaveText('已取消')
  await control('/fake', { epochMs: 30 })
})

test('关掉去混响插件：流水线里没有这一步；开回来又有了', async ({ page }) => {
  await setPlugin(page, 'dereverb', false)
  await openCharacter(page)
  await openStep(page, 'material')
  const sliceCount = (await api('GET', `/api/datasets/${datasetId}`)).body.sliceCount
  await page.getByTestId('material-upload').setInputFiles(fixtures.second)
  await expect(page.getByTestId('dataset-summary')).toContainText('1 份没清洗')
  await expect(page.getByTestId('step-state-dereverb')).toHaveCount(0)

  const before = (await control('/calls')).length
  await page.getByTestId('step-action-separate').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('（0 份没清洗）')
  expect((await api('GET', `/api/datasets/${datasetId}`)).body.sliceCount).toBe(sliceCount + 2)
  const { taskId } = await currentDataset()
  const task = (await api('GET', `/api/tasks/${taskId}`)).body
  expect(task.steps.map((step: { id: string }) => step.id)).toEqual(['separate', 'slice', 'asr'])
  const scripts = (await control('/calls')).slice(before)
  expect(scripts).toContain('separate.py')
  expect(scripts).not.toContain('dereverb.py')

  await setPlugin(page, 'dereverb', true)
  await openCharacter(page)
  await openStep(page, 'material')
  await page.getByTestId('material-upload').setInputFiles(fixtures.second)
  await expect(page.getByTestId('dataset-summary')).toContainText('1 份没清洗')
  const returned = (await api('GET', '/api/preprocess/steps')).body as Array<{ id: string }>
  expect(returned.map((step) => step.id)).toContain('dereverb')
})

test('重新打开去混响后清洗：任务里有这一步，完成后流程卡片收起', async ({ page }) => {
  await openCharacter(page)
  // 上一个测试已经传了一份没清洗的素材。
  await expect(page.getByTestId('dataset-summary')).toContainText('1 份没清洗')
  await expect(page.getByTestId('step-state-separate')).toHaveText('未开始')
  await page.getByTestId('step-action-separate').click()
  await expect(page.getByTestId('dataset-summary')).toContainText('（0 份没清洗）')
  const { taskId } = await currentDataset()
  await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status).toBe('succeeded')
  const task = (await api('GET', `/api/tasks/${taskId}`)).body
  expect(task.steps.map((step: { id: string }) => step.id)).toEqual(['separate', 'dereverb', 'slice', 'asr'])
  await expect(page.getByTestId('step-state-asr')).toHaveText('完成')
})

test('清洗出错：这一步变红，写清是哪一步、出了什么错；已完成的步骤不重跑，重试只做没做完的', async ({ page }) => {
  await openCharacter(page)
  await openStep(page, 'material')
  await page.getByTestId('material-upload').setInputFiles(fixtures.second)
  await expect(page.getByTestId('dataset-summary')).toContainText('1 份没清洗')
  await control('/fake', { failScript: 'slice.py' })
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-expanded', 'true')
  const taskId = await startedTaskId(page, (await currentDataset()).taskId)
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'error')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'error')
  // 各步状态：前两步完成，切片失败，识别还没开始。
  await expect(page.getByTestId('step-state-separate')).toHaveText('完成')
  await expect(page.getByTestId('step-state-dereverb')).toHaveText('完成')
  await expect(page.getByTestId('step-state-slice')).toHaveText('失败')
  await expect(page.getByTestId('step-state-asr')).toHaveText('未开始')
  // 出错写在这一步里：哪一步、哪个文件出了未知错误；还能看日志，列表里的小状态也跟着变。
  await expect(page.getByTestId(`task-error-${taskId}`)).toContainText('切片在“第二集.wav”出了未知错误')
  await expect(page.getByTestId(`character-status-${characterId}`)).toContainText('清洗出错')
  await page.getByTestId(`task-log-toggle-${taskId}`).click()
  await expect(page.getByTestId(`task-log-${taskId}`)).toBeVisible()
  // 失败块上给主按钮“重试这一步”；切片现在可跳过，识别块给“跳过切片”；导入已清洗好的音频的入口也在这里。
  await expect(page.getByTestId('step-action-slice')).toHaveText('重试这一步')
  await expect(page.getByTestId('step-action-slice')).toHaveClass(/button-primary/)
  await expect(page.getByTestId('step-action-asr')).toHaveAttribute('data-action', 'skip')
  await expect(page.getByTestId('step-action-asr')).toHaveText('跳过切片')
  await expect(page.getByTestId('import-cleaned-open')).toBeVisible()

  // 排除故障后重试：已完成的前两步不重跑，只做切片和识别。
  await control('/fake', { failScript: null })
  const before = await control('/calls')
  await page.getByTestId('step-action-slice').click()
  await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status).toBe('succeeded')
  await expect(page.getByTestId('step-state-asr')).toHaveText('完成')
  const scripts = (await control('/calls')).slice(before.length)
  expect(scripts).not.toContain('separate.py')
  expect(scripts).not.toContain('dereverb.py')
  expect(scripts).toContain('slice.py')
  await expect(page.getByTestId('step-clean')).not.toHaveAttribute('data-state', 'error')
  await expect(page.getByTestId(`character-status-${characterId}`)).not.toContainText('清洗出错')
})

/** 新建一个角色，传两份素材（第一集 12 秒、第二集 8 秒），返回数据集编号和第二集的素材编号。 */
async function characterWithTwoMaterials(page: Page, name: string) {
  await page.goto('/characters')
  await createCharacter(page, name)
  const id = await selectedCharacterId(page)
  const dataset = (await api('GET', `/api/datasets?characterId=${id}`)).body
  await page.getByTestId('material-upload').setInputFiles([fixtures.material, fixtures.second])
  await expect(page.getByTestId('materials')).toContainText('第二集.wav')
  const materials = (await api('GET', `/api/datasets/${dataset.id}/materials`)).body
  const second = materials.find((item: { name: string }) => item.name === '第二集.wav')
  return { id, datasetId: dataset.id as number, secondId: second.id as number }
}

test('清洗中途对某个文件出错：红字写明哪一步哪个文件，给出继续、跳过、看日志；继续只做没做完的，已做完的步骤和文件不重跑', async ({ page }) => {
  const { id, datasetId: dataset, secondId } = await characterWithTwoMaterials(page, '小红')
  // 去混响对第二集出错：去背景音两份都做完了，去混响做完第一集。
  await control('/fake', { failFiles: { 'dereverb.py': [`${secondId}.wav`] } })
  await page.getByTestId('step-action-separate').click()
  await expect.poll(async () => (await api('GET', `/api/datasets/${dataset}`)).body.taskId).not.toBeNull()
  const { taskId } = (await api('GET', `/api/datasets/${dataset}`)).body
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'error')
  await expect(page.getByTestId('step-state-separate')).toHaveText('完成')
  await expect(page.getByTestId('step-state-dereverb')).toHaveText('失败')
  await expect(page.getByTestId('step-state-slice')).toHaveText('未开始')
  const error = page.getByTestId(`task-error-${taskId}`)
  // 认不出原因：写明哪一步、哪个文件出了未知错误，不贴异常原文，原文只在日志里。
  await expect(error).toContainText('去混响在“第二集.wav”出了未知错误')
  await expect(error).not.toContainText('cannot process')
  // 失败块给“重试这一步”，下一个块给“跳过去混响”；还能看日志，看得到脚本的输出。
  await expect(page.getByTestId('step-action-dereverb')).toHaveText('重试这一步')
  await expect(page.getByTestId('step-action-dereverb')).toHaveClass(/button-primary/)
  await expect(page.getByTestId('step-action-slice')).toHaveAttribute('data-action', 'skip')
  await expect(page.getByTestId('step-action-slice')).toHaveText('跳过去混响')
  await page.getByTestId(`task-log-toggle-${taskId}`).click()
  await expect(page.getByTestId(`task-log-${taskId}`)).toContainText('去混响：第一集.wav（第 1/2 份）')
  await expect(page.getByTestId(`task-log-${taskId}`)).toContainText(`cannot process ${secondId}.wav`)
  await expect(page.getByTestId(`character-status-${id}`)).toContainText('清洗出错')

  // 排除故障后继续：去背景音不再跑；第一集出错前已经做完交回，去混响只补第二集；切片、识别两份一次做完。
  await control('/fake', { failFiles: null })
  const before = (await control('/calls?inputs')).length
  await page.getByTestId('step-action-dereverb').click()
  await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status).toBe('succeeded')
  await expect(page.getByTestId('step-state-asr')).toHaveText('完成')
  const ran = (await control('/calls?inputs')).slice(before) as Array<{ script: string; inputs: string[] }>
  expect(ran.map((call) => call.script)).toEqual(['dereverb.py', 'slice.py', 'asr.py'])
  expect(ran[0]!.inputs).toEqual([`${secondId}/${secondId}.wav`])
  await expect(page.getByTestId('step-clean')).not.toHaveAttribute('data-state', 'error')
  await expect(page.getByTestId(`character-status-${id}`)).not.toContainText('清洗出错')
  expect((await api('GET', `/api/datasets/${dataset}`)).body).toMatchObject({ sliceCount: 5, pendingMaterialCount: 0 })
})

test('清洗出错后跳过去混响：这一步从任务里去掉、标已跳过，后面的接着做完', async ({ page }) => {
  const { id, datasetId: dataset, secondId } = await characterWithTwoMaterials(page, '小蓝')
  await control('/fake', { failFiles: { 'dereverb.py': [`${secondId}.wav`] } })
  await page.getByTestId('step-action-separate').click()
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'error')
  await control('/fake', { failFiles: null })
  const before = (await control('/calls')).length
  await page.getByTestId('step-action-slice').click()
  const { taskId } = (await api('GET', `/api/datasets/${dataset}`)).body
  await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status).toBe('succeeded')
  await expect(page.getByTestId('step-state-dereverb')).toHaveText('已跳过')
  await expect(page.getByTestId('step-state-asr')).toHaveText('完成')
  const task = (await api('GET', `/api/tasks/${taskId}`)).body
  expect(task.steps.map((step: { id: string }) => step.id)).toEqual(['separate', 'slice', 'asr'])
  expect((await control('/calls')).slice(before)).toEqual(['slice.py', 'asr.py'])
  await expect(page.getByTestId(`character-status-${id}`)).not.toContainText('清洗出错')
  expect((await api('GET', `/api/datasets/${dataset}`)).body).toMatchObject({ sliceCount: 5, pendingMaterialCount: 0 })
})

// ---- 里程碑 10：清洗、训练各故意弄错一次，在出错处看到原因和下一步（合成、导出在 dubbing.spec.ts） ----
test('清洗弄错一次（显存不够）：出错处写明哪一步哪个文件，原因写成人话，给下一步；原文在看日志里；排除后继续做完', async ({ page }) => {
  const { datasetId: dataset } = await characterWithTwoMaterials(page, '小橙')
  await control('/fake', { failScript: 'slice.py', failMessage: 'RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB' })
  await page.getByTestId('step-action-separate').click()
  await expect.poll(async () => (await api('GET', `/api/datasets/${dataset}`)).body.taskId).not.toBeNull()
  const { taskId } = (await api('GET', `/api/datasets/${dataset}`)).body
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'error')
  const error = page.getByTestId(`task-error-${taskId}`)
  // 先说发生了什么（哪一步、什么原因），再说怎么办；不直接贴异常原文。
  // 两份素材一次交给脚本，脚本一开始就失败，说不清是哪个文件，只写哪一步。
  await expect(error).toContainText('切片出错：显卡显存不够')
  await expect(page.getByTestId(`task-error-next-${taskId}`)).toContainText('关掉其他占用显卡的程序')
  await expect(error).not.toContainText('CUDA')
  // 原文在看日志里。
  await page.getByTestId(`task-log-toggle-${taskId}`).click()
  await expect(page.getByTestId(`task-log-${taskId}`)).toContainText('CUDA out of memory')
  await expect(page.getByTestId('step-action-slice')).toHaveText('重试这一步')

  await control('/fake', { failScript: null, failMessage: null })
  await page.getByTestId('step-action-slice').click()
  await expect.poll(async () => (await api('GET', `/api/tasks/${taskId}`)).body.status).toBe('succeeded')
  await expect(page.getByTestId('step-state-asr')).toHaveText('完成')
})

test('训练弄错一次（磁盘满）：模型表里训练那一行写明原因和下一步，原文在看日志里；排除后可以重试做完', async ({ page }) => {
  await control('/fake', { failScript: 's2_train.py', failMessage: 'OSError: [Errno 28] No space left on device' })
  await openCharacter(page)
  // 前面的测试留下了没校对的新切片，先确认校对完成，GSV 才能训练。
  await openStep(page, 'clean')
  await page.getByTestId('review-complete').click()
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'done')
  await openStep(page, 'model')
  await page.getByTestId('train-gsv-open').click()
  await page.getByTestId('training-model-name').fill('磁盘满了的训练')
  await page.getByTestId('training-params').locator('summary').click()
  await page.getByTestId('training-param-sovitsEpochs').fill('2')
  await page.getByTestId('training-param-gptEpochs').fill('2')
  await page.getByTestId('training-submit').click()
  await expect.poll(async () => (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body.at(-1)?.modelName).toBe('磁盘满了的训练')
  const training = (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body.at(-1)
  await expect(page.getByTestId(`training-item-status-${training.id}`)).toHaveText('失败', { timeout: 30_000 })
  const error = page.getByTestId(`task-error-${training.taskId}`)
  await expect(error).toContainText('磁盘空间满了')
  await expect(page.getByTestId(`task-error-next-${training.taskId}`)).toContainText('清理磁盘空间')
  await expect(error).not.toContainText('Errno')
  await page.getByTestId(`task-log-toggle-${training.taskId}`).click()
  await expect(page.getByTestId(`task-log-${training.taskId}`)).toContainText('No space left on device')

  // 排除原因后重试：从没做完的那步继续，训练做完、模型登记。
  await control('/fake', { failScript: null, failMessage: null })
  await page.getByTestId(`task-retry-${training.taskId}`).click()
  await expect.poll(async () => (await api('GET', `/api/gsv/trainings/${training.id}`)).body.modelId, { timeout: 30_000 }).not.toBeNull()
})

test('导入已清洗好的音频（给 TTS 用）：先列出文件再确认；只做识别，之后照常校对；版本号第二段加 1；校对完成前变声就能训练、TTS 不能', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '小绿')
  const id = await selectedCharacterId(page)
  const dataset = (await api('GET', `/api/datasets?characterId=${id}`)).body
  await page.getByTestId('import-material-open').click()
  // 先列出选中的文件：文件名、大小、类型。
  await page.getByTestId('import-material-files').setInputFiles([fixtures.clipA, fixtures.clipB])
  await expect(page.getByTestId('import-material-list')).toContainText('干净的一句.wav')
  await expect(page.getByTestId('import-material-list')).toContainText('WAV 音频')
  await expect(page.getByTestId('import-material-item-1')).toContainText('干净的另一句.wav')
  // 用途用 TTS、变声的标记；默认给 TTS 用。
  await expect(page.getByTestId('import-material-dialog').getByTestId('voice-mark-tts')).toBeVisible()
  await expect(page.getByTestId('import-material-purpose-tts')).toBeChecked()
  const before = (await control('/calls')).length
  await page.getByTestId('import-material-confirm').click()
  await expect(page.getByTestId('import-material-dialog')).toHaveCount(0)

  // 版本号第二段加 1；只识别，没有去背景音、去混响、切片；导入的两份一次识别完。
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.0')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'active')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'active')
  expect((await control('/calls')).slice(before)).toEqual(['asr.py'])
  const slices = (await api('GET', `/api/datasets/${dataset.id}/slices`)).body.items
  expect(slices.map((slice: { text: string; reviewed: boolean }) => [slice.text, slice.reviewed])).toEqual([
    ['第1句funasr', false],
    ['第2句funasr', false],
  ])
  // 没有“等着常规清洗”的素材：没有“做这一步”按钮。
  await expect(page.locator('[data-action="run"]')).toHaveCount(0)

  // 切片有了：模型这一步就能做。变声（RVC）可以训练，TTS（GSV）要校对完成。
  await expect(page.getByTestId('step-model')).toHaveAttribute('data-state', 'active')
  await openStep(page, 'model')
  await expect(page.getByTestId('train-rvc-open')).toBeEnabled()
  await page.getByTestId('train-gsv-open').click()
  await expect(page.getByTestId('train-gsv-blocker')).toContainText(/没校对/)
  await openStep(page, 'clean')
  await page.getByTestId('review-complete').click()
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'done')
  await openStep(page, 'model')
  await expect(page.getByTestId('train-gsv-open')).toBeEnabled()
})

const purposeNoteTexts = {
  tts: '每段音频要配文字。导入后先自动识别，你校对完才能训练。训练好后，输入文字就能用这个角色的声音念出来。',
  conversion: '只学音色，不用文字，导入后就能训练。训练好后，能把一段录音变成这个角色的声音。',
  both: '两样都想要选“给 TTS 用”：这些切片变声训练也能用。反过来不行。',
}

// ---- 修体验问题：弹窗不超出屏幕、不清洗直接用素材、模型两张卡片排法一致 ----

test('导入已清洗好的音频一次选 600 个文件：弹窗不超出屏幕，文件表在框内滚动，表头上方写合计，确认按钮始终看得到', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '小批量')
  await page.getByTestId('import-material-open').click()
  // 用途旁写清两者区别（和“不清洗，直接用这些素材”共用同一份文案）。
  for (const kind of ['tts', 'conversion', 'both'] as const) {
    await expect(page.getByTestId(`import-material-purpose-note-${kind}`)).toHaveText(purposeNoteTexts[kind])
  }
  const wav = Buffer.from('RIFF\0\0\0\0WAVE')
  await page.getByTestId('import-material-files').setInputFiles(
    Array.from({ length: 600 }, (_, index) => ({ name: `clip-${String(index).padStart(3, '0')}.wav`, mimeType: 'audio/wav', buffer: wav })),
  )
  await expect(page.getByTestId('import-material-total')).toHaveText('共 600 个文件、共 7 KB')
  await expect(page.getByTestId('import-material-item-599')).toBeAttached()

  const viewport = page.viewportSize()!
  const modal = page.getByTestId('import-material-dialog').locator('.modal')
  const box = (await modal.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height)
  await expect(page.getByTestId('import-material-confirm')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('import-material-cancel')).toBeInViewport({ ratio: 1 })

  // 表在框内滚动：内容比框高；滚到底后表头仍在框顶，最后一行看得到。
  const list = page.getByTestId('import-material-list')
  const sizes = await list.evaluate((element) => ({ scroll: element.scrollHeight, client: element.clientHeight }))
  expect(sizes.scroll).toBeGreaterThan(sizes.client)
  await list.evaluate((element) => element.scrollTo(0, element.scrollHeight))
  await expect(page.getByTestId('import-material-item-599')).toBeInViewport()
  const [head, frame] = await Promise.all([list.locator('.import-file-head').boundingBox(), list.boundingBox()])
  expect(Math.abs(head!.y - frame!.y)).toBeLessThan(3)
  await expect(page.getByTestId('import-material-confirm')).toBeInViewport({ ratio: 1 })
  await page.getByTestId('import-material-cancel').click()
  await expect(page.getByTestId('import-material-dialog')).toHaveCount(0)
})

test('矮窗口下别的弹窗也不超出屏幕：导入模型的确认按钮够得着', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 })
  await page.goto('/characters')
  await selectCharacter(page, '小批量')
  await openStep(page, 'model')
  await page.getByTestId('gsv-import-open').click()
  await page.getByTestId('gsv-import-name').fill('矮窗口')
  const modal = page.getByTestId('gsv-import-dialog').locator('.modal')
  const box = (await modal.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(420)
  await page.getByTestId('gsv-import-note').fill('x')
  // 矮窗口放不下时在框内滚动，滚一下就够得着。
  await page.getByTestId('gsv-import-confirm').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('gsv-import-confirm')).toBeInViewport({ ratio: 1 })
  await page.getByTestId('gsv-import-cancel').click()
})

test('不清洗，直接用这些素材（给变声用）：素材变成已校对的切片，不跑任何清洗脚本；版本号第二段加 1；变声立即可训练', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/characters')
  await createCharacter(page, '小直接')
  const id = await selectedCharacterId(page)
  await page.getByTestId('material-upload').setInputFiles([fixtures.clipA, fixtures.clipB])
  await expect(page.getByTestId('materials')).toContainText('干净的另一句.wav')
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.1.0')
  await openStep(page, 'clean')
  // 入口在清洗这一步里；弹窗里选用途（说法和导入已清洗好的音频一样），旁边提示没清洗效果可能不好。
  await page.getByTestId('use-direct-open').click()
  const dialog = page.getByTestId('use-direct-dialog')
  await expect(dialog.getByTestId('voice-mark-tts')).toBeVisible()
  await expect(dialog.getByTestId('voice-mark-conversion')).toBeVisible()
  await expect(page.getByTestId('use-direct-purpose-tts')).toBeChecked()
  for (const kind of ['tts', 'conversion', 'both'] as const) {
    await expect(page.getByTestId(`use-direct-purpose-note-${kind}`)).toHaveText(purposeNoteTexts[kind])
  }
  await expect(page.getByTestId('use-direct-warning')).toHaveText('素材没有清洗，训练效果可能不好')
  await page.getByTestId('use-direct-purpose-conversion').check()
  const before = (await control('/calls')).length
  await page.getByTestId('use-direct-confirm').click()
  await expect(dialog).toHaveCount(0)

  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.2.0')
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'done')
  expect((await control('/calls')).slice(before)).toEqual([])
  // 素材都已清洗：入口和“做这一步”都没了。
  await expect(page.getByTestId('use-direct-entry')).toHaveCount(0)
  await expect(page.locator('[data-action="run"]')).toHaveCount(0)
  const dataset = (await api('GET', `/api/datasets?characterId=${id}`)).body
  const slices = (await api('GET', `/api/datasets/${dataset.id}/slices`)).body.items
  expect(slices.map((slice: { text: string; reviewed: boolean }) => [slice.text, slice.reviewed])).toEqual([
    ['', true],
    ['', true],
  ])
  await openStep(page, 'model')
  await expect(page.getByTestId('train-rvc-open')).toBeEnabled()
})

test('不清洗，直接用这些素材（给 TTS 用）：只做识别，之后照常校对', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '小直接二')
  await page.getByTestId('material-upload').setInputFiles([fixtures.clipA, fixtures.clipB])
  await expect(page.getByTestId('materials')).toContainText('干净的一句.wav')
  await openStep(page, 'clean')
  const before = (await control('/calls')).length
  await page.getByTestId('use-direct-open').click()
  await page.getByTestId('use-direct-confirm').click()
  await expect(page.getByTestId('use-direct-dialog')).toHaveCount(0)
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'active')
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 1.2.0')
  expect((await control('/calls')).slice(before)).toEqual(['asr.py'])
  await openStep(page, 'clean')
  await page.getByTestId('review-complete').click()
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'done')
})

test('不清洗，直接用这些素材：有超过 30 秒的素材时整个操作被拒绝，说出是哪些文件并建议走正常清洗，什么都没改', async ({ page }) => {
  await page.goto('/characters')
  await createCharacter(page, '小直接三')
  const id = await selectedCharacterId(page)
  await page.getByTestId('material-upload').setInputFiles([fixtures.clipA, fixtures.long])
  await expect(page.getByTestId('materials')).toContainText('很长的一段.wav')
  await openStep(page, 'clean')
  await page.getByTestId('use-direct-open').click()
  await page.getByTestId('use-direct-confirm').click()
  await expect(page.getByTestId('use-direct-error')).toContainText('很长的一段.wav')
  await expect(page.getByTestId('use-direct-error')).toContainText('正常清洗')
  await expect(page.getByTestId('use-direct-error')).not.toContainText('干净的一句.wav')
  await page.getByTestId('use-direct-cancel').click()
  const dataset = (await api('GET', `/api/datasets?characterId=${id}`)).body
  expect(dataset).toMatchObject({ sliceCount: 0, pendingMaterialCount: 2, version: '1.1.0' })
  // 还能走正常清洗。
  await expect(page.getByTestId('step-action-separate')).toBeVisible()
})

test('模型这一步：GSV 和 RVC 两张卡片排法一致，标题在左、按钮在右，两张卡片底边对齐', async ({ page }) => {
  await page.goto('/characters')
  await selectCharacter(page, '小直接二')
  await openStep(page, 'model')
  const gsv = page.getByTestId('gsv-block')
  const rvc = page.getByTestId('rvc-block')
  await expect(page.getByTestId('train-gsv-open')).toBeVisible()
  await expect(page.getByTestId('train-rvc-open')).toBeVisible()
  const geometry = async (block: typeof gsv, train: string, imp: string) => {
    const [card, title, trainBox, importBox] = await Promise.all([
      block.boundingBox(),
      block.locator('.engine-head h4').boundingBox(),
      page.getByTestId(train).boundingBox(),
      page.getByTestId(imp).boundingBox(),
    ])
    return { card: card!, title: title!, trainBox: trainBox!, importBox: importBox! }
  }
  const [a, b] = [await geometry(gsv, 'train-gsv-open', 'gsv-import-open'), await geometry(rvc, 'train-rvc-open', 'rvc-import-open')]
  for (const item of [a, b]) {
    // 按钮在标题右边、和标题同一行，训练在前、导入在后。
    expect(item.trainBox.x).toBeGreaterThan(item.title.x + item.title.width)
    expect(item.trainBox.y).toBeLessThan(item.title.y + item.title.height)
    expect(item.importBox.x).toBeGreaterThan(item.trainBox.x)
    expect(Math.abs(item.importBox.y - item.trainBox.y)).toBeLessThan(2)
  }
  // 两张卡片：顶、底边都对齐；按钮在各自卡片里的位置一样。
  expect(Math.abs(a.card.y - b.card.y)).toBeLessThan(2)
  expect(Math.abs(a.card.y + a.card.height - (b.card.y + b.card.height))).toBeLessThan(2)
  expect(Math.abs(a.trainBox.y - a.card.y - (b.trainBox.y - b.card.y))).toBeLessThan(2)
})

test('删训练记录：已登记的模型保留；删数据集：训练出的模型保留，随即建一份空的，版本第一段加 1', async ({ page }) => {
  // 取消的那次训练还有一行记录，删掉它。
  await openCharacter(page)
  await openStep(page, 'model')
  const trainings = (await api('GET', `/api/gsv/trainings?characterId=${characterId}`)).body
  const cancelled = trainings.find((item: { status: string }) => item.status === 'cancelled')
  expect(cancelled).toBeTruthy()
  await page.getByTestId(`training-item-delete-${cancelled.id}`).click()
  await expect(page.getByTestId(`training-item-${cancelled.id}`)).toHaveCount(0)
  expect((await api('GET', `/api/gsv/trainings/${cancelled.id}`)).status).toBe(404)

  const models = (await api('GET', `/api/gsv/models?characterId=${characterId}`)).body
  const modelCount = models.length
  const old = await currentDataset()
  expect(old.version).toMatch(/^1\.\d+\.\d+$/)
  await openStep(page, 'material')
  await page.getByTestId('dataset-delete').click()
  await expect(page.getByTestId('dataset-version')).toHaveText('版本 2.0.0')
  await expect(page.getByTestId('dataset-summary')).toContainText('素材 0 份')
  expect((await currentDataset()).id).not.toBe(old.id)
  expect((await api('GET', `/api/gsv/models?characterId=${characterId}`)).body).toHaveLength(modelCount)
  // 剩下的模型仍标着训练时的版本号；现在数据集是 2.0.0。
  await expect(page.getByTestId(`gsv-model-dataset-version-${models[0].id}`)).toContainText('当前 2.0.0')
  // 数据集空了：清洗校对回到还不能做，训练按钮点了会写明缺什么。
  await expect(page.getByTestId('step-clean')).toHaveAttribute('data-state', 'blocked')
  await page.getByTestId('train-gsv-open').click()
  await expect(page.getByTestId('train-gsv-blocker')).toContainText('清洗校对完成后可训练')
})

test('整体更换素材：清空全部素材和切片，换成新的，版本号第一段加 1', async ({ page }) => {
  await openCharacter(page)
  await openStep(page, 'material')
  await page.getByTestId('material-upload').setInputFiles(fixtures.second)
  const before = (await currentDataset()).version
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByTestId('material-replace').setInputFiles(fixtures.material)
  const [major] = before.split('.').map(Number)
  await expect(page.getByTestId('dataset-version')).toHaveText(`版本 ${major! + 1}.0.0`)
  await expect(page.getByTestId('materials')).toContainText('第一集.wav')
  await expect(page.getByTestId('materials')).not.toContainText('第二集.wav')
  await expect(page.getByTestId('dataset-summary')).toContainText('素材 1 份（1 份没清洗），切片 0/0 段')
})

test('关掉训练插件：训练按钮和训练中的行消失，模型表还在；关掉数据集插件：素材、清洗校对两步消失，训练插件一起停下', async ({ page }) => {
  await setPlugin(page, 'training', false)
  await openCharacter(page)
  await openStep(page, 'model')
  await expect(page.getByTestId('gsv-block')).toBeVisible()
  await expect(page.getByTestId('train-gsv-open')).toHaveCount(0)
  await setPlugin(page, 'training', true)
  await openCharacter(page)
  await openStep(page, 'model')
  await expect(page.getByTestId('train-gsv-open')).toBeVisible()

  const dependents = (await api('GET', '/api/plugins/dataset/dependents')).body
  expect(dependents).toEqual(expect.arrayContaining(['training', 'separate', 'dereverb', 'slice', 'asr']))
  await page.goto('/settings')
  await page.getByTestId('plugin-toggle-dataset').click()
  await page.getByTestId('confirm-disable').click()
  await expect(page.getByTestId('plugin-row-dataset')).toContainText('已关闭')
  await page.getByTestId('nav-character').click()
  await selectCharacter(page, '小明')
  await expect(page.getByTestId('step-material')).toHaveCount(0)
  await expect(page.getByTestId('step-clean')).toHaveCount(0)
  await expect(page.getByTestId('step-model')).toBeVisible()
  await expect(page.getByTestId('train-gsv-open')).toHaveCount(0)
  await restorePlugins(page)
})

test('整条链跑下来，交给计算容器里脚本的参数、工作目录、环境变量和配置里都没有宿主的用户数据路径', async () => {
  const { entries, dataDir, calls } = await control('/audit')
  expect(entries.filter((entry: { kind: string }) => entry.kind === 'run').length).toBeGreaterThan(5)
  expect(entries.some((entry: { kind: string }) => entry.kind === 'service')).toBe(true)
  expect(JSON.stringify(entries)).not.toContain(dataDir)
  // 替身记下的清单和训练配置的内容也一样。
  expect(calls.length).toBeGreaterThan(5)
  expect(JSON.stringify(calls)).not.toContain(dataDir)
})
