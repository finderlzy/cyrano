// 用真实的 GSV、真实的权重和参考音频、真实的浏览器验证“基础推理”的完成标准：
// 页面选参考音频能合成出声音；v2Pro 与 v2ProPlus 的模型都能用；关掉调参插件后按默认值合成。
// 不下载任何东西：在 .verify/inference-real 下建运行目录，把 gsv、env 链接到本机已有的位置，
// 环境定义用“已就绪”的那份，其余全走生产代码，经 HTTP 和页面操作。
//
// 用法：
//   pnpm tsx e2e/inference-real.ts --gsv <GSV 源码目录> --env <运行环境前缀> \
//     --pro-gpt <v2Pro 语言模型> --pro-sovits <v2Pro 声学模型> \
//     --plus-gpt <v2ProPlus 语言模型> --plus-sovits <v2ProPlus 声学模型> \
//     --ref <3 到 10 秒的音频> --ref-text <参考文本> [--ref-lang ja] [--text <要合成的文本>] [--text-lang ja]
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { processesUnder } from '@cyrano/plugin-gsv/testing'
import type { Task } from '../packages/shared/src/task'

const { values: args } = parseArgs({
  options: {
    gsv: { type: 'string' },
    env: { type: 'string' },
    'pro-gpt': { type: 'string' },
    'pro-sovits': { type: 'string' },
    'plus-gpt': { type: 'string' },
    'plus-sovits': { type: 'string' },
    ref: { type: 'string' },
    'ref-text': { type: 'string' },
    'ref-lang': { type: 'string', default: 'ja' },
    text: { type: 'string', default: '先輩、今日は一緒に帰りませんか？ちょっとお話ししたいことがあるんです。' },
    'text-lang': { type: 'string', default: 'ja' },
  },
})
const required = (name: keyof typeof args): string => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}

const WEB_PORT = 5181
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const root = join(repoRoot, '.verify', 'inference-real')
const gsvDir = realpathSync(required('gsv'))
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, 'out'), { recursive: true })
symlinkSync(gsvDir, join(root, 'gsv'))
symlinkSync(realpathSync(required('env')), join(root, 'env'))

let passed = 0
function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`未通过：${message}`)
  passed++
  console.log(`  [通过] ${message}`)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const seconds = (file: string) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }))

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck() }),
})

async function call(method: string, path: string, body?: unknown) {
  const isForm = body instanceof FormData
  const response = await fetch(`${host.url}${path}`, {
    method,
    headers: body === undefined || isForm ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())
  return { status: response.status, body: data as any, type }
}
const fileForm = (fields: Record<string, string>, files: Record<string, string>) => {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  for (const [key, path] of Object.entries(files)) form.append(key, new Blob([readFileSync(path)]), path.split('/').pop())
  return form
}
async function waitTask(id: number, ms = 600_000): Promise<Task> {
  const deadline = Date.now() + ms
  for (;;) {
    const task = (await call('GET', `/api/tasks/${id}`)).body as Task
    if (!['queued', 'running'].includes(task.status)) return task
    if (Date.now() > deadline) throw new Error(`任务 ${id} 超时：${JSON.stringify(task)}`)
    await sleep(500)
  }
}
/** 发起一次合成并等它结束，把音频存下来，返回文件和时长。 */
async function synthesize(label: string, body: Record<string, unknown>) {
  const started = Date.now()
  const reply = await call('POST', '/api/gsv/inferences', body)
  if (reply.status !== 202) throw new Error(`${label}：发起失败 ${reply.status} ${JSON.stringify(reply.body)}`)
  const task = await waitTask(reply.body.taskId)
  if (task.status !== 'succeeded') throw new Error(`${label}：任务没有成功 ${JSON.stringify(task)}`)
  const audio = await call('GET', `/api/gsv/inferences/${reply.body.id}/audio`)
  const file = join(root, 'out', `${label}.wav`)
  writeFileSync(file, audio.body)
  const duration = seconds(file)
  console.log(`  ${label}：${((Date.now() - started) / 1000).toFixed(1)} 秒合成出 ${duration.toFixed(2)} 秒的音频，存在 ${file}`)
  return { record: reply.body, audio: audio.body as Buffer, type: audio.type, file, duration }
}

console.log('一、备好角色、参考音频、两种底模的模型（真实权重，版本由真实 GSV 识别）')
const character = (await call('POST', '/api/characters', { name: '真实推理', language: required('ref-lang') })).body
const reference = (await call('POST', '/api/gsv/references', fileForm({ characterId: String(character.id), text: required('ref-text') }, { file: required('ref') }))).body
check(reference.id > 0, `登记参考音频：${reference.duration} 秒`)
const pro = await call('POST', '/api/gsv/models', fileForm({ characterId: String(character.id), name: 'v2Pro 模型' }, { gpt: required('pro-gpt'), sovits: required('pro-sovits') }))
check(pro.status === 201 && pro.body.version === 'v2Pro', `导入 v2Pro 的权重，识别为 ${pro.body.version}`)
const plus = await call('POST', '/api/gsv/models', fileForm({ characterId: String(character.id), name: 'v2ProPlus 模型' }, { gpt: required('plus-gpt'), sovits: required('plus-sovits') }))
check(plus.status === 201 && plus.body.version === 'v2ProPlus', `导入 v2ProPlus 的权重，识别为 ${plus.body.version}`)
const ids = (modelId: number) => ({ characterId: character.id, modelId, referenceId: reference.id, text: required('text'), language: required('text-lang') })

console.log('二、经接口合成：两种底模各一次；GSV 按需拉起、模型由后端切换')
const gsv = host.ctx.get('gsv')!
check(gsv.status().status === 'stopped', '合成前 GSV 没有启动')
const first = await synthesize('v2Pro', ids(pro.body.id))
check(first.audio.subarray(0, 4).toString() === 'RIFF' && first.type.includes('audio/wav') && first.duration > 1, 'v2Pro 的模型合成出声音')
check(gsv.status().model === 'v2Pro 模型', `GSV 被按需拉起，装着 ${gsv.status().model}`)
const second = await synthesize('v2ProPlus', ids(plus.body.id))
check(second.audio.subarray(0, 4).toString() === 'RIFF' && second.duration > 1, 'v2ProPlus 的模型合成出声音')
check(gsv.status().model === 'v2ProPlus 模型', `后端切换了模型：${gsv.status().model}`)
const after = (await call('GET', `/api/gsv/last-used?characterId=${character.id}`)).body
check(after.modelId === plus.body.id && after.referenceId === reference.id, '上次选择更新为这次的模型和参考音频')

console.log('三、语速：调参插件生效；关掉后按默认值合成，传它的参数返回 422')
const slow = await synthesize('语速0.6', { ...ids(plus.body.id), params: { speed: 0.6 } })
const fast = await synthesize('语速1.65', { ...ids(plus.body.id), params: { speed: 1.65 } })
check(fast.duration < slow.duration * 0.75, `语速 1.65 的 ${fast.duration.toFixed(2)} 秒明显短于语速 0.6 的 ${slow.duration.toFixed(2)} 秒`)
check((await call('PATCH', '/api/plugins/speed', { enabled: false })).status === 200, '关掉语速插件')
check(((await call('GET', '/api/gsv/inferences/params')).body as unknown[]).length === 0, '参数列表里没有语速')
const rejected = await call('POST', '/api/gsv/inferences', { ...ids(plus.body.id), params: { speed: 1.2 } })
check(rejected.status === 422 && rejected.body.code === 'unknown_parameter', `传语速被拒：${rejected.body.message}`)
const plain = await synthesize('关掉语速后', ids(plus.body.id))
check(plain.duration > fast.duration && plain.duration < slow.duration, `按默认语速合成：${plain.duration.toFixed(2)} 秒，介于快慢两次之间`)
check((await call('PATCH', '/api/plugins/speed', { enabled: true })).status === 200, '开回语速插件')

console.log('四、参考音频的文件不在了：调用 GSV 之前拦下')
const lost = (await call('POST', '/api/gsv/references', fileForm({ characterId: String(character.id), text: required('ref-text') }, { file: required('ref') }))).body
rmSync(host.ctx.get('gsvModel')!.getReference(lost.id)!.path)
const missing = await call('POST', '/api/gsv/inferences', { ...ids(plus.body.id), referenceId: lost.id })
check(missing.status === 422 && missing.body.code === 'reference_file_missing', `返回自己的错误：${missing.body.message}`)
await call('DELETE', `/api/gsv/references/${lost.id}`)

console.log('五、页面：真实浏览器操作真实后端（GSV 也是真的）')
const vite = spawn('pnpm', ['--filter', '@cyrano/web', 'dev'], {
  cwd: repoRoot,
  env: { ...process.env, CYRANO_BACKEND_URL: host.url, CYRANO_WEB_PORT: String(WEB_PORT) },
  stdio: 'ignore',
  detached: true,
})
const stopVite = () => {
  try {
    process.kill(-vite.pid!, 'SIGTERM')
  } catch {
    // 已经退出。
  }
}
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${WEB_PORT}`).then((r) => r.ok, () => false)) break
    await sleep(300)
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage()
  const pageSynthesize = async (label: string) => {
    const before = (await call('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0].id
    await page.getByTestId('inference-text').fill(required('text'))
    await page.getByTestId('inference-submit').click()
    let record
    for (let i = 0; i < 100 && !record; i++) {
      const latest = (await call('GET', `/api/gsv/inferences?characterId=${character.id}&size=1`)).body.items[0]
      if (latest.id !== before) record = latest
      else await sleep(100)
    }
    await page.getByTestId(`task-status-${record.taskId}`).getByText('成功').waitFor({ timeout: 600_000 })
    const player = page.getByTestId('inference-result-audio')
    await player.waitFor()
    // 页面里的播放器能读出这段音频（没有报错），说明浏览器能播放它。
    // GSV 写的 WAV 头里不带总长，浏览器读到的时长是 Infinity，所以时长用 ffprobe 量存下来的文件。
    const playable = await player.evaluate(
      (element: HTMLAudioElement) =>
        new Promise<number>((resolve) => {
          if (element.readyState >= 1) return resolve(element.duration)
          element.addEventListener('loadedmetadata', () => resolve(element.duration), { once: true })
          element.addEventListener('error', () => resolve(-1), { once: true })
          element.load()
        }),
    )
    const audio = await call('GET', `/api/gsv/inferences/${record.id}/audio`)
    const file = join(root, 'out', `${label}.wav`)
    writeFileSync(file, audio.body)
    return { record, playable: playable !== -1, duration: seconds(file) }
  }

  await page.goto(`http://127.0.0.1:${WEB_PORT}/inference`)
  await page.getByTestId('inference-reference-text').waitFor()
  check((await page.getByTestId('inference-model').inputValue()) === String(plus.body.id), '页面默认选中上次用的模型')
  check((await page.getByTestId('inference-reference-text').innerText()) === required('ref-text'), '参考文本自动带出')
  await page.getByTestId('inference-model').selectOption(String(pro.body.id))
  const viaPagePro = await pageSynthesize('页面-v2Pro')
  check(viaPagePro.playable && viaPagePro.duration > 1, `页面上用 v2Pro 合成出声音：播放器能读，${viaPagePro.duration.toFixed(2)} 秒`)
  await page.getByTestId('inference-model').selectOption(String(plus.body.id))
  await page.getByTestId('inference-params').locator('summary').click()
  await page.getByTestId('param-speed').fill('1.3')
  const viaPagePlus = await pageSynthesize('页面-v2ProPlus-语速1.3')
  check(viaPagePlus.playable && viaPagePlus.duration > 1 && viaPagePlus.record.params.speed === 1.3, `页面上用 v2ProPlus、语速 1.3 合成出声音：播放器能读，${viaPagePlus.duration.toFixed(2)} 秒`)
  await page.screenshot({ path: join(root, 'inference-page.png'), fullPage: true })

  await page.goto(`http://127.0.0.1:${WEB_PORT}/plugins`)
  await page.getByTestId('plugin-toggle-speed').click()
  await page.getByTestId('plugin-row-speed').getByText('已关闭').waitFor()
  await page.getByTestId('nav-inference').click()
  await page.getByTestId('inference-params').locator('summary').click()
  await page.getByTestId('inference-params-empty').waitFor()
  check((await page.getByTestId('param-speed').count()) === 0, '在插件页关掉语速后，参数面板里没有它')
  const viaPageDefault = await pageSynthesize('页面-关掉语速')
  check(viaPageDefault.playable && viaPageDefault.duration > 1 && Object.keys(viaPageDefault.record.params).length === 0, `关掉语速后页面照常合成，按默认值：播放器能读，${viaPageDefault.duration.toFixed(2)} 秒`)
  await browser.close()
} finally {
  stopVite()
}

console.log('六、删除角色：推理记录和音频一起删掉')
const audioDir = join(root, 'data', 'inferences', String(character.id))
check(existsSync(audioDir), '删除前推理音频目录在')
check((await call('DELETE', `/api/characters/${character.id}`)).status === 204, '删除角色')
check((await call('GET', `/api/gsv/inferences?characterId=${character.id}`)).body.total === 0 && !existsSync(audioDir), '推理记录和音频目录都不在了')

console.log('七、收尾')
await host.close()
const deadline = Date.now() + 20_000
const leftovers = () =>
  [...processesUnder(root), ...processesUnder(gsvDir).filter((item) => item.cwd === gsvDir)].filter((item) => item.pid !== process.pid)
while (leftovers().length && Date.now() < deadline) await sleep(200)
check(leftovers().length === 0, '宿主关闭后没有残留进程')
console.log(`全部通过（${passed} 项）`)
