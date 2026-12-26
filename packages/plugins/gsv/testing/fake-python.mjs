// 测试替身：顶替 GSV 运行环境里的 python。
// - 运行 api_v2.py 时，起一个行为与 GSV 推理服务相同的小 HTTP 服务；
// - 运行 GSV 适配插件的 weights.py 时，按假权重文件里写的版本回答；
// - 运行 GSV 适配插件的 make_config.py 时，按模板加覆盖项写出配置；
// - 运行 GSV 的特征提取和训练脚本时，按真实脚本的输入输出约定写出假的特征和权重；
// - GSV 目录下 fake-scripts/<脚本文件名>.mjs 存在时，改为执行它（插件自带脚本的替身）；
// - 其余脚本交给系统的 python3，让“插件自带的脚本”真的跑起来。
// 行为开关放在 GSV 目录下的 fake-gsv.json 里：{ startupMs, crashOnStart, ignoreTerm, epochMs, failScript, failFiles }。
// 特征提取、训练和插件脚本的每次运行都记进 GSV 目录下的 fake-calls.jsonl（含清单和配置的内容），测试据此核对参数。
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
while (args[0] && args[0].startsWith('-')) args.shift()
const script = args.shift() ?? ''

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 一段能播放的 16 位单声道 WAV。配音导出要真的混音，测试不能让替身只回一段 JSON。
function wavBuffer(seconds, rate = 44100) {
  const samples = Math.round(seconds * rate)
  const data = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index++) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * index) / rate) * 0.2 * 32767), index * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const gsvDir = process.env.CYRANO_FAKE_GSV ?? process.cwd()
const behaviour = readJson(join(gsvDir, 'fake-gsv.json')) ?? {}
const name = basename(script)
const training = {
  '1-get-text.py': getText,
  '2-get-hubert-wav32k.py': getHubert,
  '2-get-sv.py': getSv,
  '3-get-semantic.py': getSemantic,
  's2_train.py': trainSovits,
  's1_train.py': trainGpt,
  'make_config.py': makeConfig,
}
const fakeScript = join(gsvDir, 'fake-scripts', `${name}.mjs`)

if (name === 'api_v2.py') await serve(args)
else if (name === 'weights.py') identify(args)
else if (training[name] || existsSync(fakeScript)) {
  record()
  process.on('SIGTERM', () => process.exit(143))
  try {
    // failMessage 让这次失败带上指定的原因（例如显存不够），用来验证界面把原因写成人话。
    if (behaviour.failScript === name) throw new Error(behaviour.failMessage ?? `${name} failed (fake)`)
    const module = training[name] ? null : await import(pathToFileURL(fakeScript).href)
    // 一份一份处理的替身（checksEachFile）做到那个文件才失败，前面做完的照常交出；其余的一开始就失败。
    if (module?.checksEachFile) globalThis.fakeFailFile = failOnFile
    else failOnBadFile()
    if (training[name]) await training[name](args)
    else await module.default(args)
    process.exit(0)
  } catch (error) {
    console.error(`Traceback (fake): ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
} else passthrough()

// 清洗脚本的输入目录：识别用 --input，其余的是第一个参数。
function inputDir() {
  const dir = option(args, '--input') ?? args[0]
  return dir && existsSync(dir) && statSync(dir).isDirectory() ? dir : null
}

// 输入目录里的文件，按相对路径列出来；子目录递归，键写成“子目录/文件名”。
function walkInput(dir, base = dir) {
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...walkInput(full, base))
    else found.push(relative(base, full).replaceAll('\\', '/'))
  }
  return found.sort()
}

// failFiles 里 { 脚本名: [文件名] }：输入目录里有这些文件，这个脚本就失败，用来造“某一份素材出错”。
// 写文件名（不写子目录）也认，批量识别时输入是按素材分目录的。
function failOnBadFile() {
  const bad = behaviour.failFiles?.[name]
  const dir = inputDir()
  if (!bad || !dir) return
  const hit = walkInput(dir).find((file) => bad.includes(file) || bad.includes(basename(file)))
  if (hit) throw new Error(`cannot process ${hit} (fake)`)
}

// 替身做到某个文件时问一声：在 failFiles 里就失败，原因里只写文件名，和真脚本一样。
function failOnFile(file) {
  const bad = behaviour.failFiles?.[name]
  if (bad && (bad.includes(file) || bad.includes(basename(file)))) throw new Error(`cannot process ${basename(file)} (fake)`)
}

// ---- 特征提取与训练的替身 ----

function record() {
  const keys = [
    'inp_text', 'inp_wav_dir', 'exp_name', 'opt_dir', 'i_part', 'all_parts', 'is_half', 'version',
    'bert_pretrained_dir', 'cnhubert_base_dir', 'sv_path', 'pretrained_s2G', 's2config_path',
    '_CUDA_VISIBLE_DEVICES', 'hz', 'PYTHONPATH',
  ]
  const env = Object.fromEntries(keys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]))
  // 清单和配置文件在计算容器的临时工作目录里，用完就删；内容一并记下，测试才看得到。
  const read = (file) => (file && existsSync(file) ? readFileSync(file, 'utf8') : undefined)
  const config = read(option(args, '--config') ?? option(args, '--config_file'))
  const dir = inputDir()
  const inputs = dir ? walkInput(dir) : undefined
  const call = { script: name, args, env, cwd: process.cwd(), list: read(process.env.inp_text), config: config ? JSON.parse(config) : undefined, inputs }
  appendFileSync(join(gsvDir, 'fake-calls.jsonl'), `${JSON.stringify(call)}\n`)
}

function need(path, what) {
  if (!path || !existsSync(path)) throw new Error(`${what} not found: ${path}`)
}

// 清单每行：音频路径|说话人|语言|文本。inp_wav_dir 为空时直接用清单里的路径。
function listEntries() {
  need(process.env.inp_text, 'inp_text')
  const wavDir = process.env.inp_wav_dir
  return readFileSync(process.env.inp_text, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [path, , language, text] = line.split('|')
      const file = basename(path)
      return { file, path: wavDir ? join(wavDir, file) : path, language, text }
    })
}

function getText() {
  need(process.env.bert_pretrained_dir, 'bert')
  const out = process.env.opt_dir
  mkdirSync(join(out, '3-bert'), { recursive: true })
  const rows = listEntries().map((entry) => {
    if (entry.text.includes('[fail]')) throw new Error(`cannot clean text: ${entry.text}`)
    console.log(entry.file)
    return `${entry.file}\tph ${entry.language}\t[1]\t${entry.text}`
  })
  writeFileSync(join(out, `2-name2text-${process.env.i_part}.txt`), `${rows.join('\n')}\n`)
}

function getHubert() {
  need(process.env.cnhubert_base_dir, 'cnhubert')
  const out = process.env.opt_dir
  mkdirSync(join(out, '4-cnhubert'), { recursive: true })
  mkdirSync(join(out, '5-wav32k'), { recursive: true })
  for (const entry of listEntries()) {
    need(entry.path, 'wav')
    writeFileSync(join(out, '4-cnhubert', `${entry.file}.pt`), 'hubert')
    writeFileSync(join(out, '5-wav32k', entry.file), readFileSync(entry.path))
  }
}

function getSv() {
  need(process.env.sv_path, 'sv')
  const out = process.env.opt_dir
  mkdirSync(join(out, '7-sv_cn'), { recursive: true })
  for (const entry of listEntries()) writeFileSync(join(out, '7-sv_cn', `${entry.file}.pt`), 'sv')
}

function getSemantic() {
  need(process.env.pretrained_s2G, 'pretrained_s2G')
  need(process.env.s2config_path, 's2config')
  const rows = listEntries().map((entry) => `${entry.file}\t1 2 3`)
  writeFileSync(join(process.env.opt_dir, `6-name2semantic-${process.env.i_part}.tsv`), `${rows.join('\n')}\n`)
}

function configArg(list, flag) {
  const file = option(list, flag)
  need(file, 'config')
  return JSON.parse(readFileSync(file, 'utf8'))
}

// 有续训存档就从存档的下一轮接着训，与真实脚本一致。
async function trainSovits(list) {
  const config = configArg(list, '--config')
  need(config.train.pretrained_s2G, 'pretrained_s2G')
  need(config.train.pretrained_s2D, 'pretrained_s2D')
  const version = config.model.version
  const ckptDir = join(config.data.exp_dir, `logs_s2_${version}`)
  need(ckptDir, 'logs_s2 dir')
  need(join(config.data.exp_dir, '6-name2semantic.tsv'), 'semantic')
  const done = readdirSync(ckptDir).map((file) => Number(/^G_(\d+)\.pth$/.exec(file)?.[1] ?? 0))
  const start = Math.max(0, ...done) + 1
  console.log(`start training from epoch ${start}`)
  // 与真实脚本一样，只在“每几轮存一次”的倍数上存档和存权重。
  const every = config.train.save_every_epoch ?? 1
  // 真实脚本不建权重目录，目录不在时存权重的异常被它自己吞掉，只是没有权重。
  need(config.save_weight_dir, 'save_weight_dir')
  const weights = { kind: 'sovits', version, trainedBy: 'fake', name: config.name }
  for (let epoch = start; epoch <= config.train.epochs; epoch++) {
    await sleep(behaviour.epochMs ?? 20)
    if (epoch % every === 0) {
      writeFileSync(join(ckptDir, `G_${epoch}.pth`), 'ckpt')
      writeFileSync(join(config.save_weight_dir, `${config.name}_e${epoch}_s${epoch * 7}.pth`), JSON.stringify(weights))
    }
    console.log(`====> Epoch: ${epoch}`)
  }
}

async function trainGpt(list) {
  const config = configArg(list, '--config_file')
  need(config.pretrained_s1, 'pretrained_s1')
  need(config.train_semantic_path, 'semantic')
  need(config.train_phoneme_path, 'phoneme')
  if (process.env.hz !== '25hz') throw new Error('hz must be 25hz')
  const epochs = config.train.epochs
  for (let epoch = 0; epoch < epochs; epoch++) {
    await sleep(behaviour.epochMs ?? 20)
    console.log(`Epoch ${epoch}/${epochs - 1}: 100%|██████████| 3/3 [00:01<00:00]`)
  }
  mkdirSync(config.train.half_weights_save_dir, { recursive: true })
  writeFileSync(
    join(config.train.half_weights_save_dir, `${config.train.exp_name}-e${epochs}.ckpt`),
    JSON.stringify({ kind: 'gpt', family: 'v2', trainedBy: 'fake' }),
  )
}

// 与 scripts/make_config.py 同样的约定：模板、覆盖项（JSON）、输出位置。替身的模板都是 JSON，输出也写 JSON。
function makeConfig([template, overrides, output]) {
  const data = JSON.parse(readFileSync(template, 'utf8'))
  const patch = JSON.parse(readFileSync(overrides, 'utf8'))
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) data[key] = { ...(data[key] ?? {}), ...value }
    else data[key] = value
  }
  writeFileSync(output, JSON.stringify(data))
}

function option(list, name) {
  const index = list.indexOf(name)
  return index >= 0 ? list[index + 1] : undefined
}

async function serve(list) {
  const host = option(list, '-a') ?? '127.0.0.1'
  const port = Number(option(list, '-p') ?? 9880)
  const config = readJson(option(list, '-c') ?? '') ?? {}
  const custom = config.custom ?? {}
  if (!custom.version) {
    console.error('AssertionError: Invalid version!')
    process.exit(1)
  }
  let gpt = custom.t2s_weights_path ?? null
  let sovits = custom.vits_weights_path ?? null

  console.log('fake gsv: loading models')
  // 真实的 GSV 也会派生子进程；用它检查整组清理。
  spawn('sleep', ['3600'], { stdio: 'ignore' })
  if (behaviour.ignoreTerm) process.on('SIGTERM', () => console.log('fake gsv: ignoring SIGTERM'))
  await sleep(behaviour.startupMs ?? 50)
  // 启动时装的角色权重也要花加载时间（权重坏了的情况留给换权重的接口去报，这里不崩）。
  for (const path of [gpt, sovits]) {
    if (path && existsSync(path)) await sleep(readJson(path)?.loadMs ?? 0)
  }
  if (behaviour.crashOnStart) {
    console.error('RuntimeError: CUDA out of memory (fake)')
    process.exit(3)
  }

  const reply = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type })
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
  }

  // 换权重：文件不在、或写着 broken，就照 GSV 的样子返回 400。
  const load = async (path, which) => {
    const weights = path && existsSync(path) ? readJson(path) : null
    if (!weights || weights.broken) {
      return { ok: false, body: { message: `change ${which} weight failed`, Exception: `cannot load ${path}` } }
    }
    await sleep(weights.loadMs ?? 0)
    return { ok: true }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)
    if (url.pathname === '/docs') return reply(res, 200, '<html>docs</html>', 'text/html')
    if (url.pathname === '/set_gpt_weights' || url.pathname === '/set_sovits_weights') {
      const which = url.pathname === '/set_gpt_weights' ? 'gpt' : 'sovits'
      const path = url.searchParams.get('weights_path')
      if (!path) return reply(res, 400, { message: `${which} weight path is required` })
      // 记下换权重的调用，测试据此判断有没有多余的切换。
      appendFileSync(join(gsvDir, 'fake-switch.jsonl'), `${JSON.stringify({ which, path })}\n`)
      const result = await load(path, which)
      if (!result.ok) return reply(res, 400, result.body)
      if (which === 'gpt') gpt = path
      else sovits = path
      return reply(res, 200, { message: 'success' })
    }
    if (url.pathname === '/tts' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
      if (!body.text) return reply(res, 400, { message: 'text is required' })
      // 推理服务可能已经在跑，失败原因每次现读，测试中途改了也算数。
      if (String(body.text).includes('[fail]')) {
        return reply(res, 400, { message: 'tts failed', Exception: (readJson(join(gsvDir, 'fake-gsv.json')) ?? behaviour).ttsFailException ?? 'fake failure' })
      }
      // 行为里的 ttsDelayMs 让每一句都慢一点，用来观察整批合成进行到一半的样子。
      await sleep(Number(body.fake_delay_ms ?? behaviour.ttsDelayMs ?? 0))
      // 配音的导出要真的混音：行为里开了 ttsWav 就回一段能播放的 WAV。
      // 同时把请求记进 fake-tts.jsonl，测试据此核对语速等参数。
      appendFileSync(join(gsvDir, 'fake-tts.jsonl'), `${JSON.stringify(body)}\n`)
      if (behaviour.ttsWav) return reply(res, 200, wavBuffer(Number(behaviour.ttsSeconds ?? 2)), 'audio/wav')
      // 合成结果里写明当时装着哪对权重，测试据此判断有没有换到一半。
      const payload = JSON.stringify({ gpt, sovits, request: body })
      return reply(res, 200, Buffer.concat([Buffer.from('RIFF'), Buffer.from(payload)]), 'audio/wav')
    }
    reply(res, 404, { detail: 'Not Found' })
  })
  server.listen(port, host, () => console.log(`Uvicorn running on http://${host}:${port}`))
  process.on('SIGTERM', () => {
    if (behaviour.ignoreTerm) return
    server.close()
    process.exit(0)
  })
}

// 与 scripts/weights.py 同样的输出约定：最后一行是 JSON。
function identify([gptPath, sovitsPath]) {
  const result = (body) => {
    console.log(JSON.stringify(body))
    process.exit(0)
  }
  const gpt = gptPath && existsSync(gptPath) ? readJson(gptPath) : null
  const sovits = sovitsPath && existsSync(sovitsPath) ? readJson(sovitsPath) : null
  if (!sovits || sovits.kind !== 'sovits') {
    result({ ok: false, code: 'invalid_weights', message: '声学模型权重无法识别', path: sovitsPath })
  }
  if (!gpt || gpt.kind !== 'gpt') {
    result({ ok: false, code: 'invalid_weights', message: '语言模型权重无法识别', path: gptPath })
  }
  const sovitsFamily = sovits.version === 'v1' ? 'v1' : 'v2'
  if (gpt.family !== sovitsFamily) {
    result({
      ok: false,
      code: 'weights_version_mismatch',
      message: '两份权重的版本对不上',
      gpt: gpt.family,
      sovits: sovits.version,
    })
  }
  result({ ok: true, version: sovits.version })
}

function passthrough() {
  // 计算容器里没有系统的 python3 时，由 CYRANO_FAKE_PYTHON 指一个。
  const python = process.env.CYRANO_FAKE_PYTHON ?? (existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3')
  const child = spawn(python, ['-s', script, ...args], { stdio: 'inherit' })
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
  process.on('SIGTERM', () => process.exit(143))
}
