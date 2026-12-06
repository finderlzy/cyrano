// 用真实的 GSV 和真实的音频、权重验证“角色与 GSV 模型”：
// 版本识别、非 WAV 音频的时长测量、登记的文件能被 GSV 真正拿去合成、删除后不留文件和进程。
// 不下载任何东西，用本机已有的 GSV 源码、运行环境和权重；全部走生产代码，经 HTTP 操作。
//
// 用法：
//   pnpm tsx e2e/character-real.ts --gsv <GSV 源码目录> --env <运行环境前缀> \
//     --gpt <语言模型权重> --sovits <声学模型权重> --ref <3 到 10 秒的音频> --ref-text <参考文本> [--ref-lang ja]
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { processesUnder } from '@cyrano/plugin-gsv/testing'

const { values: args } = parseArgs({
  options: {
    gsv: { type: 'string' },
    env: { type: 'string' },
    gpt: { type: 'string' },
    sovits: { type: 'string' },
    ref: { type: 'string' },
    'ref-text': { type: 'string' },
    'ref-lang': { type: 'string', default: 'ja' },
  },
})
const required = (name: keyof typeof args): string => {
  const value = args[name]
  if (typeof value !== 'string' || !value) throw new Error(`缺少参数 --${name}`)
  return value
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const root = join(repoRoot, '.verify', 'character-real')
const gsvDir = realpathSync(required('gsv'))
const envDir = realpathSync(required('env'))
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, 'tmp'), { recursive: true })
symlinkSync(gsvDir, join(root, 'gsv'))
symlinkSync(envDir, join(root, 'env'))

let passed = 0
function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`未通过：${message}`)
  passed++
  console.log(`  [通过] ${message}`)
}
const ffmpeg = (...argv: string[]) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...argv])
const probe = (file: string) =>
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
  return { status: response.status, body: data as any }
}

const fileForm = (fields: Record<string, string>, files: Record<string, string>) => {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  for (const [key, path] of Object.entries(files)) form.append(key, new Blob([readFileSync(path)]), path.split('/').pop())
  return form
}

const refWav = required('ref')
const refSeconds = probe(refWav)
console.log(`参考音频 ${refWav}：${refSeconds.toFixed(2)} 秒`)

console.log('一、角色')
const character = (await call('POST', '/api/characters', { name: '真实验证', language: 'ja' })).body
check(character.id >= 1 && Object.keys(character).sort().join() === 'createdAt,id,language,name,note', '新建角色，只有名字、语言、备注')

console.log('二、参考音频：各种格式用真实 GSV 环境量时长')
const registered = await call('POST', '/api/gsv/references', fileForm({ characterId: String(character.id), text: required('ref-text'), language: required('ref-lang') }, { file: refWav }))
check(registered.status === 201 && Math.abs(registered.body.duration - refSeconds) < 0.05, `WAV：时长 ${registered.body.duration} 秒与 ffprobe 的 ${refSeconds.toFixed(2)} 秒一致`)

for (const [format, codec] of [['flac', 'flac'], ['mp3', 'libmp3lame'], ['ogg', 'libvorbis']] as const) {
  const file = join(root, 'tmp', `ref.${format}`)
  ffmpeg('-i', refWav, '-c:a', codec, file)
  const reply = await call('POST', '/api/gsv/references', fileForm({ characterId: String(character.id), text: required('ref-text') }, { file }))
  check(reply.status === 201 && Math.abs(reply.body.duration - probe(file)) < 0.1, `${format.toUpperCase()}（经 GSV 环境里的解码库）：时长 ${reply.body.duration} 秒，与 ffprobe 的 ${probe(file).toFixed(2)} 秒一致`)
}

const long = join(root, 'tmp', 'long.mp3')
ffmpeg('-stream_loop', '4', '-i', refWav, '-t', '12.4', '-c:a', 'libmp3lame', long)
const tooLong = await call('POST', '/api/gsv/references', fileForm({ characterId: String(character.id), text: '太长' }, { file: long }))
check(tooLong.status === 422 && tooLong.body.code === 'reference_duration_out_of_range', `超过 10 秒的 MP3 被拦下：${tooLong.body.message}`)

const notAudio = join(root, 'tmp', 'notes.mp3')
writeFileSync(notAudio, '这不是音频，只是一段文字。'.repeat(20))
const junk = await call('POST', '/api/gsv/references', fileForm({ characterId: String(character.id), text: '乱来' }, { file: notAudio }))
check(junk.status === 422 && junk.body.code === 'invalid_audio', `不是音频的文件被拦下：${junk.body.message}`)
const list = (await call('GET', `/api/gsv/references?characterId=${character.id}`)).body
check(list.length === 4, '被拦下的文件没有留下记录')

console.log('三、模型：导入真实权重，版本由真实 GSV 识别')
const started = Date.now()
const imported = await call('POST', '/api/gsv/models', fileForm({ characterId: String(character.id), name: '真实模型' }, { gpt: required('gpt'), sovits: required('sovits') }))
console.log(`  导入耗时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`)
check(imported.status === 201 && imported.body.source === 'imported' && imported.body.baseModel === null, `版本识别为 ${imported.body.version}`)

const swapped = await call('POST', '/api/gsv/models', fileForm({ characterId: String(character.id), name: '放反了' }, { gpt: required('sovits'), sovits: required('gpt') }))
check(swapped.status === 422 && swapped.body.code === 'invalid_weights', `两份权重放反了被拦下：${swapped.body.message}`)
check((await call('GET', `/api/gsv/models?characterId=${character.id}`)).body.length === 1, '被拦下的导入没有留下记录')
check(readdirSync(join(root, 'data', 'gsv', String(character.id), 'models')).length === 1, '被拦下的导入没有留下文件')
check(readdirSync(join(root, 'data', 'gsv', '.tmp')).length === 0, '临时文件已清理')

console.log('四、衔接：登记的文件能被 GSV 拿去合成，上次选择能更新')
const characterService = host.ctx.get('gsvModel')!
const gsv = host.ctx.get('gsv')!
const model = characterService.getModel(imported.body.id)!
const reference = characterService.getReference(registered.body.id)!
const synthesized = await gsv.synthesize({
  model: { gptPath: model.gptPath, sovitsPath: model.sovitsPath, label: model.name },
  text: 'こんにちは、これはテストです。',
  textLang: 'ja',
  refAudioPath: reference.path,
  promptText: reference.text,
  promptLang: reference.language,
})
writeFileSync(join(root, 'out.wav'), synthesized.audio)
check(synthesized.audio.subarray(0, 4).toString() === 'RIFF' && synthesized.audio.length > 10_000, `用登记的模型和参考音频合成出音频：${synthesized.audio.length} 字节，已存到 ${join(root, 'out.wav')}`)
characterService.setLastUsed(character.id, { modelId: model.id, referenceId: reference.id })
const lastUsed = (await call('GET', `/api/gsv/last-used?characterId=${character.id}`)).body
check(lastUsed.modelId === model.id && lastUsed.referenceId === reference.id, '更新上次选择')
check(host.ctx.get('gsv')!.status().status === 'running', '合成时 GSV 被按需拉起')

console.log('五、页面：真实浏览器操作真实后端（GSV 也是真的）')
const vite = spawn('pnpm', ['--filter', '@cyrano/web', 'dev'], {
  cwd: repoRoot,
  env: { ...process.env, CYRANO_BACKEND_URL: host.url, CYRANO_WEB_PORT: '5178' },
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
    if (await fetch('http://127.0.0.1:5178').then((r) => r.ok, () => false)) break
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:5178/characters')
  await page.getByTestId('character-new-name').fill('页面里的角色')
  await page.getByTestId('character-new-language').selectOption({ label: '日语' })
  await page.getByTestId('character-create').click()
  await page.getByTestId('character-title').waitFor()
  // 参考音频和模型在 GSV 模型页，选刚建的那个角色。
  await page.goto('http://127.0.0.1:5178/gsv-models')
  const select = page.getByTestId('gsv-model-character')
  await select.selectOption({ label: (await select.locator('option').filter({ hasText: '页面里的角色' }).first().textContent())! })
  await page.getByTestId('references-panel').waitFor()

  await page.getByTestId('reference-file').setInputFiles(refWav)
  await page.getByTestId('reference-text').fill(required('ref-text'))
  await page.getByTestId('reference-register').click()
  await page.getByText(`${Number(refSeconds.toFixed(2))} 秒`).first().waitFor()
  check(true, `页面登记真实音频：显示时长 ${Number(refSeconds.toFixed(2))} 秒`)

  await page.getByTestId('reference-file').setInputFiles(notAudio)
  await page.getByTestId('reference-text').fill('随便写一句')
  await page.getByTestId('reference-register').click()
  await page.getByTestId('reference-error').waitFor()
  check(true, `页面显示后端的提示：${await page.getByTestId('reference-error').innerText()}`)

  await page.getByTestId('model-new-name').fill('页面导入的模型')
  await page.getByTestId('model-gpt').setInputFiles(required('gpt'))
  await page.getByTestId('model-sovits').setInputFiles(required('sovits'))
  await page.getByTestId('model-import').click()
  const version = page.locator('[data-testid^="model-version-"]').first()
  await version.waitFor({ timeout: 120_000 })
  check((await version.innerText()) === imported.body.version, `页面导入真实权重：显示版本 ${await version.innerText()}`)

  await page.screenshot({ path: join(root, 'gsv-models-page.png'), fullPage: true })
  await page.locator('li[data-testid^="model-"]').first().getByText('删除').click()
  await page.getByTestId('model-delete-confirm').click()
  await page.getByTestId('model-count').getByText('共 0 个').waitFor()
  await page.locator('li[data-testid^="reference-"]').first().getByText('删除').click()
  await page.getByTestId('reference-delete-confirm').click()
  await page.getByTestId('reference-count').getByText('共 0 条').waitFor()
  await page.goto('http://127.0.0.1:5178/characters')
  await page.getByText('页面里的角色').first().click()
  await page.getByTestId('character-delete').click()
  await page.getByTestId('character-delete-confirm').click()
  await page.getByTestId('character-list').getByText('页面里的角色').waitFor({ state: 'detached' })
  check(true, '页面删除模型、参考音频、角色')
  await browser.close()
} finally {
  stopVite()
}

console.log('六、删除')
const del = await call('DELETE', `/api/gsv/models/${model.id}`)
check(del.status === 204 && !existsSync(model.gptPath) && !existsSync(model.sovitsPath), '删除模型后权重文件不在了')
check((await call('GET', `/api/gsv/last-used?characterId=${character.id}`)).body.modelId === null, '“上次使用”的模型被删后清空')
check((await call('DELETE', `/api/characters/${character.id}`)).status === 204 && !existsSync(join(root, 'data', 'gsv', String(character.id))), '删除角色后目录整个不在了')

console.log('七、收尾')
await host.close()
const deadline = Date.now() + 20_000
const leftovers = () => processesUnder(root).filter((item) => item.pid !== process.pid)
while (leftovers().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200))
check(leftovers().length === 0, '宿主关闭后没有残留进程')
console.log(`全部通过（${passed} 项）`)
