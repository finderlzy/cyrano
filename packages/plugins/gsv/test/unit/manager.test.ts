// GSV 适配的推理服务、合成与识别权重：经计算端交给计算容器（同进程里起的真程序），GSV 是替身。
// 推理服务是计算容器里的常驻进程；权重和参考音频按文件传过去，交给 GSV 的是那一侧的路径。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ComputeClient } from '@cyrano/plugin-compute/client'
import { GsvManager, TTS_SERVICE } from '../../src/manager'
import {
  installFakeGsv,
  processesUnder,
  readFakeAudio,
  readFakeSwitches,
  setFakeGsvBehaviour,
  startFakeCompute,
  waitNoProcessesUnder,
  writeFakeModel,
  type FakeCompute,
} from '../../src/testing'

let root: string

// 拉起推理服务时直接装的角色模型。
const startModel = () => writeFakeModel(join(root, 'models'), 'start')
let compute: FakeCompute
let client: ComputeClient
let manager: GsvManager

async function setup(options: { gpu?: boolean; environments?: Record<string, never>; idleMs?: number; startTimeoutMs?: number } = {}) {
  await manager?.dispose()
  await compute?.close()
  compute = await startFakeCompute(root, { gpu: options.gpu ?? false, environments: options.environments })
  client = new ComputeClient({ url: compute.url })
  await client.refresh()
  manager = new GsvManager({
    compute: () => client as never,
    idleMs: options.idleMs ?? 60_000,
    startTimeoutMs: options.startTimeoutMs ?? 5000,
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-gsv-'))
  installFakeGsv(root)
  writeFileSync(join(root, 'ref.wav'), 'RIFFref')
  await setup()
})

afterEach(async () => {
  await manager.dispose()
  await compute.close()
  await waitNoProcessesUnder(root).finally(() => rm(root, { recursive: true, force: true }))
})

function synthesis(model: ReturnType<typeof writeFakeModel>, text = '你好') {
  return {
    model,
    text,
    textLang: 'zh',
    refAudioPath: join(root, 'ref.wav'),
    promptText: '参考文本',
    promptLang: 'zh',
  }
}

const servers = () =>
  processesUnder(root).filter((item) => item.cmdline.includes('api_v2.py') && !item.cmdline.includes('cyrano-guard'))

// 合成时推理服务装着的权重：是计算容器模型缓存里的文件，内容和宿主上的那对一样。
function expectLoaded(audio: { gpt: string; sovits: string }, model: { gptPath: string; sovitsPath: string }) {
  for (const [remote, local] of [
    [audio.gpt, model.gptPath],
    [audio.sovits, model.sovitsPath],
  ] as const) {
    expect(remote.startsWith(join(root, 'compute', 'cache'))).toBe(true)
    expect(readFileSync(remote, 'utf8')).toBe(readFileSync(local, 'utf8'))
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('启停', () => {
  it('一开始没有启动', () => {
    expect(manager.status()).toEqual({ status: 'stopped', model: null })
    expect(processesUnder(root)).toEqual([])
  })

  it('拉起后处于运行中，启动配置里写的是角色模型而不是底模，配置文件放在推理服务自己的临时目录里，按计算容器有没有显卡选设备', async () => {
    const model = startModel()
    await manager.start(model)
    expect(manager.status()).toEqual({ status: 'running', model: 'start' })
    const dir = readdirSync(join(root, 'compute', 'work')).find((name) => name.startsWith(`svc-${TTS_SERVICE}-`))!
    const config = JSON.parse(readFileSync(join(root, 'compute', 'work', dir, 'tts_infer.yaml'), 'utf8'))
    expect(config.custom).toMatchObject({ version: 'v2Pro', device: 'cpu', is_half: false })
    // 权重是传到计算端缓存里的那一份，内容和宿主上的一样。
    expectLoaded({ gpt: config.custom.t2s_weights_path, sovits: config.custom.vits_weights_path }, model)
    expect(JSON.stringify(config)).not.toMatch(/s1v3|s2Gv2Pro/)
    // 在推理服务临时目录里的“GSV 目录影子”里运行，写下的东西不进 GSV 目录。
    expect(servers()[0]!.cwd).toBe(join(root, 'compute', 'work', dir, 'source'))
  })

  it('计算容器有显卡时用显卡和半精度', async () => {
    await setup({ gpu: true })
    await manager.start(startModel())
    const dir = readdirSync(join(root, 'compute', 'work')).find((name) => name.startsWith('svc-'))!
    const config = JSON.parse(readFileSync(join(root, 'compute', 'work', dir, 'tts_infer.yaml'), 'utf8'))
    expect(config.custom).toMatchObject({ device: 'cuda', is_half: true })
  })

  it('启动过程中状态是启动中', async () => {
    setFakeGsvBehaviour(root, { startupMs: 600 })
    const starting = manager.start(startModel())
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(manager.status().status).toBe('starting')
    await starting
    expect(manager.status().status).toBe('running')
  })

  it('同时要求拉起两次，只起一个进程', async () => {
    await Promise.all([manager.start(startModel()), manager.start(startModel())])
    expect(servers()).toHaveLength(1)
  })

  it('计算容器里的 GSV 环境不可用时拒绝拉起，返回 409 environment_not_ready', async () => {
    await setup({ environments: {} })
    await expect(manager.start(startModel())).rejects.toMatchObject({ status: 409, code: 'environment_not_ready' })
    expect(processesUnder(root)).toEqual([])
  })

  it('计算容器连不上时返回 409 environment_not_ready，details 里有原因', async () => {
    await compute.close()
    const error = await manager.start(startModel()).catch((e) => e)
    expect(error).toMatchObject({ status: 409, code: 'environment_not_ready' })
    expect(error.details.reason).toBeTruthy()
  })

  it('起不来时返回 502，原始输出放进 details，且不留进程', async () => {
    setFakeGsvBehaviour(root, { crashOnStart: true })
    const error = await manager.start(startModel()).catch((e) => e)
    expect(error).toMatchObject({ status: 502, code: 'gsv_unavailable' })
    expect(JSON.stringify(error.details)).toContain('CUDA out of memory')
    expect(manager.status().status).toBe('stopped')
    await waitNoProcessesUnder(root)
  })

  it('迟迟没有响应时按超时处理并结束进程', async () => {
    await setup({ startTimeoutMs: 300 })
    setFakeGsvBehaviour(root, { startupMs: 5000 })
    await expect(manager.start(startModel())).rejects.toMatchObject({ status: 502, code: 'gsv_unavailable' })
    await waitNoProcessesUnder(root)
  })

  it('停止后连同它派生的子进程一起退出', async () => {
    await manager.start(startModel())
    expect(processesUnder(root).length).toBeGreaterThan(1)
    await manager.stop()
    expect(manager.status()).toEqual({ status: 'stopped', model: null })
    await waitNoProcessesUnder(root)
  })

  it('不理会退出请求时被强制结束', async () => {
    setFakeGsvBehaviour(root, { ignoreTerm: true })
    await manager.start(startModel())
    await manager.stop()
    await waitNoProcessesUnder(root)
  })

  it('意外退出后状态回到未启动，下次合成时重新拉起', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.start(startModel())
    process.kill(servers()[0]!.pid, 'SIGKILL')
    await waitFor(async () => (await client.refresh(), manager.status().status === 'stopped'))
    const result = await manager.synthesize(synthesis(model))
    expectLoaded(readFakeAudio(result.audio), model)
    expect(manager.status()).toEqual({ status: 'running', model: 'a' })
  })

  it('空闲到时自动停下，再合成时自动重新拉起并换上模型', async () => {
    await setup({ idleMs: 300 })
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.synthesize(synthesis(model))
    const first = servers()[0]!.pid
    await waitFor(async () => (await client.refresh(), manager.status().status === 'stopped'), 5000)
    expect(servers()).toEqual([])
    const result = await manager.synthesize(synthesis(model, '又一句'))
    expectLoaded(readFakeAudio(result.audio), model)
    expect(readFakeAudio(result.audio).request.text).toBe('又一句')
    expect(servers()[0]!.pid).not.toBe(first)
    expect(manager.status()).toEqual({ status: 'running', model: 'a' })
  })

  it('空闲停下后计算端还没察觉时合成，照样自动重新拉起', async () => {
    await setup({ idleMs: 200 })
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.synthesize(synthesis(model))
    // 不刷新计算端的状态：它还以为推理服务在跑。
    await waitFor(() => servers().length === 0, 5000)
    const result = await manager.synthesize(synthesis(model))
    expectLoaded(readFakeAudio(result.audio), model)
  })

  it('关闭后不再接受拉起', async () => {
    await manager.start(startModel())
    await manager.dispose()
    await waitNoProcessesUnder(root)
    await expect(manager.start(startModel())).rejects.toBeTruthy()
  })
})

describe('启动时直接装角色模型', () => {
  it('第一次合成用的就是启动时装的模型，不调切换接口', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    const result = await manager.synthesize(synthesis(model))
    expectLoaded(readFakeAudio(result.audio), model)
    expect(readFakeSwitches(root)).toEqual([])
    expect(manager.status()).toEqual({ status: 'running', model: 'a' })
  })

  it('先 start 再合成同一个模型，也不调切换接口', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.start(model)
    await manager.synthesize(synthesis(model))
    expect(readFakeSwitches(root)).toEqual([])
  })

  it('服务在跑时换角色才调切换接口，且 gpt、sovits 各一次', async () => {
    const a = writeFakeModel(join(root, 'models'), 'a')
    // 计算端缓存按内容认文件，两个模型内容要不同才算两个模型。
    const b = writeFakeModel(join(root, 'models'), 'b', { loadMs: 1 })
    await manager.synthesize(synthesis(a))
    const result = await manager.synthesize(synthesis(b))
    expectLoaded(readFakeAudio(result.audio), b)
    expect(readFakeSwitches(root).map((item) => item.which)).toEqual(['gpt', 'sovits'])
    expect(manager.status()).toEqual({ status: 'running', model: 'b' })
  })

  it('停掉后重新拉起，装的是当时要用的模型，不回到上一次的', async () => {
    const a = writeFakeModel(join(root, 'models'), 'a')
    const b = writeFakeModel(join(root, 'models'), 'b', { loadMs: 1 })
    await manager.synthesize(synthesis(a))
    await manager.stop()
    const result = await manager.synthesize(synthesis(b))
    expectLoaded(readFakeAudio(result.audio), b)
    expect(readFakeSwitches(root)).toEqual([])
    expect(manager.status()).toEqual({ status: 'running', model: 'b' })
  })
})

describe('合成与切换模型', () => {
  it('没启动时合成会先拉起并换上指定的模型；权重和参考音频按文件交过去', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    const result = await manager.synthesize({ ...synthesis(model), params: { speed_factor: 1.2 } })
    expect(result.mediaType).toBe('audio/wav')
    const audio = readFakeAudio(result.audio)
    expectLoaded(audio, model)
    const ref = String(audio.request.ref_audio_path)
    expect(ref.startsWith(join(root, 'compute', 'work'))).toBe(true)
    expect(audio.request).toMatchObject({
      text: '你好',
      text_lang: 'zh',
      prompt_text: '参考文本',
      prompt_lang: 'zh',
      speed_factor: 1.2,
    })
    expect(manager.status()).toEqual({ status: 'running', model: 'a' })
  })

  it('权重只传一次，之后从模型缓存里取', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.synthesize(synthesis(model))
    await manager.stop()
    await manager.synthesize(synthesis(model))
    expect(readdirSync(join(root, 'compute', 'cache'))).toHaveLength(2)
  })

  it('调参用 Cyrano 自己的说法：语速换成 GSV 的参数名；没给就不传，由 GSV 取默认值', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    const fast = readFakeAudio((await manager.synthesize({ ...synthesis(model), options: { speed: 1.3 } })).audio)
    expect(fast.request.speed_factor).toBe(1.3)
    expect(fast.request).not.toHaveProperty('speed')
    const plain = readFakeAudio((await manager.synthesize(synthesis(model))).audio)
    expect(plain.request).not.toHaveProperty('speed_factor')
  })

  it('没给名字时环境状态里显示声学模型的文件名', async () => {
    const model = writeFakeModel(join(root, 'models'), 'b')
    await manager.loadModel({ gptPath: model.gptPath, sovitsPath: model.sovitsPath })
    expect(manager.status().model).toBe('b.pth')
  })

  it('并发合成用不同模型时，每次合成都用自己的那对权重，不会换到一半', async () => {
    const a = writeFakeModel(join(root, 'models'), 'a', { loadMs: 80 })
    const b = writeFakeModel(join(root, 'models'), 'b', { loadMs: 80 })
    const jobs = [a, b, a, b, a, b].map((model, index) => manager.synthesize(synthesis(model, `第${index}句`)))
    const results = await Promise.all(jobs)
    results.forEach((result, index) => expectLoaded(readFakeAudio(result.audio), index % 2 === 0 ? a : b))
  })

  it('模型已经装着就不再切换', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a', { loadMs: 400 })
    await manager.loadModel(model)
    const started = Date.now()
    await manager.loadModel(model)
    expect(Date.now() - started).toBeLessThan(300)
  })

  it('权重文件不存在时事先拦下，返回 422 invalid_weights', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await expect(
      manager.loadModel({ ...model, sovitsPath: join(root, 'missing.pth') }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_weights', details: { path: join(root, 'missing.pth') } })
  })

  it('GSV 拒绝加载权重时返回 502，原文放进 details，已加载的模型记为无', async () => {
    const good = writeFakeModel(join(root, 'models'), 'good')
    const bad = writeFakeModel(join(root, 'models'), 'bad', { broken: true })
    await manager.loadModel(good)
    const error = await manager.loadModel(bad).catch((e) => e)
    expect(error).toMatchObject({ status: 502, code: 'gsv_request_failed' })
    expect(JSON.stringify(error.details)).toContain('change gpt weight failed')
    expect(manager.status()).toEqual({ status: 'running', model: null })
    // 下次用回好的模型时会重新换上，而不是以为还装着。
    const result = await manager.synthesize(synthesis(good))
    expectLoaded(readFakeAudio(result.audio), good)
  })

  it('GSV 合成出错时返回 502，原文放进 details', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    const error = await manager.synthesize(synthesis(model, '这句会失败[fail]')).catch((e) => e)
    expect(error).toMatchObject({ status: 502, code: 'gsv_request_failed' })
    expect(error.details).toMatchObject({ status: 400, response: { message: 'tts failed', Exception: 'fake failure' } })
  })

  it('合成过程中 GSV 被停掉，返回 502 gsv_unavailable', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.loadModel(model)
    const running = manager.synthesize({ ...synthesis(model), params: { fake_delay_ms: 2000 } }).catch((e) => e)
    await new Promise((resolve) => setTimeout(resolve, 200))
    await manager.stop()
    expect(await running).toMatchObject({ status: 502, code: 'gsv_unavailable' })
  })
})

describe('识别权重版本', () => {
  it('识别出一对权重的版本', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a', { version: 'v2ProPlus' })
    await expect(manager.identifyWeights(model)).resolves.toEqual({ version: 'v2ProPlus' })
  })

  it('两份权重的版本对不上时返回 422 weights_version_mismatch', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a', { version: 'v2Pro', gptFamily: 'v1' })
    await expect(manager.identifyWeights(model)).rejects.toMatchObject({
      status: 422,
      code: 'weights_version_mismatch',
    })
  })

  it('文件不存在或不是权重时返回 422 invalid_weights，details 里是宿主上的文件', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await expect(
      manager.identifyWeights({ ...model, gptPath: join(root, 'none.ckpt') }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_weights' })
    const junk = join(root, 'junk.pth')
    await writeFile(junk, 'not weights')
    await expect(manager.identifyWeights({ ...model, sovitsPath: junk })).rejects.toMatchObject({
      status: 422,
      code: 'invalid_weights',
      details: { path: junk },
    })
  })

  it('识别不需要推理服务在跑', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.identifyWeights(model)
    expect(manager.status().status).toBe('stopped')
  })

  it('计算容器里的 GSV 环境不可用时返回 409 environment_not_ready', async () => {
    await setup({ environments: {} })
    const model = writeFakeModel(join(root, 'models'), 'a')
    await expect(manager.identifyWeights(model)).rejects.toMatchObject({ status: 409, code: 'environment_not_ready' })
  })
})
