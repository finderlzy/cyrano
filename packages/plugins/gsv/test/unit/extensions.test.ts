// 推理服务扩展：登记规则（合并、冲突、撤销），以及接到管理器上之后的启动配置、重启和请求参数。
// 管理器这一半走真的计算端程序（同进程起）加 GSV 替身，和 manager.test.ts 一样。
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ComputeClient } from '@cyrano/plugin-compute/client'
import { GsvExtensionRegistry } from '../../src/extensions'
import { GsvManager, TTS_SERVICE } from '../../src/manager'
import {
  installFakeGsv,
  processesUnder,
  readFakeAudio,
  readFakeSwitches,
  startFakeCompute,
  waitNoProcessesUnder,
  writeFakeModel,
  type FakeCompute,
} from '../../src/testing'

describe('登记规则', () => {
  const make = () => {
    const changes: number[] = []
    const registry = new GsvExtensionRegistry(['tts_infer.yaml'], () => changes.push(changes.length))
    return { registry, changes }
  }

  it('文件、变量、请求参数按登记先后合并；登记和撤销都通知一次', () => {
    const { registry, changes } = make()
    const revoke = registry.add({ name: 'a', files: { 'a.py': 'A' }, vars: { X: '1' }, requestParams: { batch_size: 4 } })
    registry.add({ name: 'b', files: { 'sub/b.py': 'B' }, vars: { Y: '2' }, requestParams: { parallel_infer: true } })
    expect(registry.names()).toEqual(['a', 'b'])
    expect(registry.launch()).toEqual({ files: { 'a.py': 'A', 'sub/b.py': 'B' }, vars: { X: '1', Y: '2' }, pythonPath: [] })
    expect(registry.requestParams()).toEqual({ batch_size: 4, parallel_infer: true })
    expect(changes).toHaveLength(2)
    revoke()
    revoke()
    expect(registry.names()).toEqual(['b'])
    expect(registry.requestParams()).toEqual({ parallel_infer: true })
    expect(changes).toHaveLength(3)
  })

  it('PYTHONPATH 按登记先后拼接、去重；其余变量不拼', () => {
    const { registry } = make()
    registry.add({ name: 'a', vars: { PYTHONPATH: '/x:/y' } })
    registry.add({ name: 'b', vars: { PYTHONPATH: '/y:/z' } })
    expect(registry.launch().pythonPath).toEqual(['/x', '/y', '/z'])
    expect(registry.launch().vars).toEqual({})
  })

  it('重名、占用 Cyrano 的文件名、不合法的文件名和变量名都拒绝，登记不生效', () => {
    const { registry, changes } = make()
    registry.add({ name: 'a', files: { 'a.py': 'A' } })
    expect(() => registry.add({ name: 'a' })).toThrow(/重名/)
    expect(() => registry.add({ name: '' })).toThrow(/名字/)
    expect(() => registry.add({ name: 'c', files: { 'tts_infer.yaml': '' } })).toThrow(/占用/)
    for (const path of ['/etc/x', '../x', 'a/../../x', 'a//b', './x', 'a\\b']) {
      expect(() => registry.add({ name: 'c', files: { [path]: '' } })).toThrow(/不合法/)
    }
    expect(() => registry.add({ name: 'c', vars: { 'BAD-NAME': '1' } })).toThrow(/变量名/)
    expect(() => registry.add({ name: 'c', files: { 'a.py': 'other' } })).toThrow(/文件重名/)
    expect(registry.names()).toEqual(['a'])
    expect(changes).toHaveLength(1)
  })

  it('同名变量、同名请求参数：取值相同不算冲突，不同就拒绝', () => {
    const { registry } = make()
    registry.add({ name: 'a', vars: { X: '1' }, requestParams: { batch_size: 4, nested: { k: 1 } } })
    registry.add({ name: 'b', vars: { X: '1' }, requestParams: { batch_size: 4, nested: { k: 1 } } })
    expect(() => registry.add({ name: 'c', vars: { X: '2' } })).toThrow(/环境变量冲突/)
    expect(() => registry.add({ name: 'c', requestParams: { batch_size: 8 } })).toThrow(/请求参数冲突/)
  })

  it('登记时复制一份，之后改自己的对象不影响登记', () => {
    const { registry } = make()
    const extension = { name: 'a', files: { 'a.py': 'A' }, requestParams: { batch_size: 4 } }
    registry.add(extension)
    extension.files['a.py'] = 'changed'
    extension.requestParams.batch_size = 99
    expect(registry.launch().files).toEqual({ 'a.py': 'A' })
    expect(registry.requestParams()).toEqual({ batch_size: 4 })
  })
})

describe('接到管理器上', () => {
  let root: string
  let compute: FakeCompute
  let client: ComputeClient
  let manager: GsvManager
  // 拉起推理服务时直接装的角色模型。
  const startModel = () => writeFakeModel(join(root, 'models'), 'start')

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cyrano-gsv-ext-'))
    installFakeGsv(root)
    writeFileSync(join(root, 'ref.wav'), 'RIFFref')
    compute = await startFakeCompute(root, { gpu: false })
    client = new ComputeClient({ url: compute.url })
    await client.refresh()
    manager = new GsvManager({ compute: () => client as never, idleMs: 60_000, startTimeoutMs: 5000 })
  })

  afterEach(async () => {
    await manager.dispose()
    await compute.close()
    await waitNoProcessesUnder(root).finally(() => rm(root, { recursive: true, force: true }))
  })

  const servers = () =>
    processesUnder(root).filter((item) => item.cmdline.includes('api_v2.py') && !item.cmdline.includes('cyrano-guard'))

  const synthesis = (model: ReturnType<typeof writeFakeModel>, extra: Record<string, unknown> = {}) => ({
    model,
    text: '你好',
    textLang: 'zh',
    refAudioPath: join(root, 'ref.wav'),
    promptText: '参考文本',
    promptLang: 'zh',
    ...extra,
  })

  // 计算端审计里最近一次起的推理服务：环境变量和它的临时目录。
  async function lastService(): Promise<{ vars: Record<string, string>; dir: string }> {
    const { entries } = (await (await fetch(`${compute.url}/audit`)).json()) as {
      entries: Array<{ kind: string; vars: Record<string, string>; argv: string[] }>
    }
    const services = entries.filter((entry) => entry.kind === 'service')
    const last = services[services.length - 1]!
    const dir = last.argv[last.argv.indexOf('-c') + 1]!.replace(/\/tts_infer\.yaml$/, '')
    return { vars: last.vars, dir }
  }

  const serviceDirs = () => readdirSync(join(root, 'compute', 'work')).filter((name) => name.startsWith(`svc-${TTS_SERVICE}-`))

  async function waitFor(predicate: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error('等待超时')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const optimize = {
    name: 'optimize',
    files: { 'sitecustomize.py': '# patch\n' },
    vars: { PYTHONPATH: '{{service}}', FLAG: 'on' },
    requestParams: { batch_size: 8, parallel_infer: true },
  }

  it('没有扩展时启动请求和原来一样：没有额外文件，环境变量里没有 PYTHONPATH 覆盖', async () => {
    await manager.start(startModel())
    const { vars, dir } = await lastService()
    expect(vars.PYTHONPATH).toBeUndefined()
    expect(vars.FLAG).toBeUndefined()
    expect(existsSync(join(dir, 'sitecustomize.py'))).toBe(false)
    expect(existsSync(join(dir, 'tts_infer.yaml'))).toBe(true)
  })

  it('注册后启动请求里带上文件和变量；PYTHONPATH 在扩展的路径之后接上 GSV 环境自带的', async () => {
    manager.addExtension(optimize)
    await manager.start(startModel())
    const { vars, dir } = await lastService()
    expect(readFileSync(join(dir, 'sitecustomize.py'), 'utf8')).toBe('# patch\n')
    expect(existsSync(join(dir, 'tts_infer.yaml'))).toBe(true)
    expect(vars.FLAG).toBe('on')
    const gsv = join(root, 'gsv')
    expect(vars.PYTHONPATH!.split(':')).toEqual([dir, gsv, `${gsv}/GPT_SoVITS`, `${gsv}/GPT_SoVITS/BigVGAN`, `${gsv}/tools`])
  })

  it('扩展只给了别的变量、没给 PYTHONPATH 时，不动环境自带的路径', async () => {
    manager.addExtension({ name: 'only-var', vars: { FLAG: 'on' } })
    await manager.start(startModel())
    expect((await lastService()).vars.PYTHONPATH).toBeUndefined()
  })

  it('推理服务在跑时登记扩展：停掉旧的，下次合成按新配置拉起；撤销后恢复原样', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.synthesize(synthesis(model))
    const first = servers()[0]!.pid
    expect(manager.status().status).toBe('running')

    const revoke = manager.addExtension(optimize)
    await waitFor(() => manager.status().status === 'stopped')
    await waitFor(() => servers().length === 0)

    const result = await manager.synthesize(synthesis(model))
    expect(servers()[0]!.pid).not.toBe(first)
    expect(readFakeAudio(result.audio).request).toMatchObject({ batch_size: 8, parallel_infer: true })
    const withExtension = await lastService()
    expect(withExtension.vars.FLAG).toBe('on')
    expect(existsSync(join(withExtension.dir, 'sitecustomize.py'))).toBe(true)

    revoke()
    await waitFor(() => manager.status().status === 'stopped')
    const back = await manager.synthesize(synthesis(model))
    expect(readFakeAudio(back.audio).request).not.toHaveProperty('batch_size')
    const restored = await lastService()
    expect(restored.dir).not.toBe(withExtension.dir)
    expect(restored.vars.FLAG).toBeUndefined()
    expect(existsSync(join(restored.dir, 'sitecustomize.py'))).toBe(false)
    expect(serviceDirs()).toHaveLength(1)
  })

  it('扩展变了停掉旧服务后，重拉时直接装当时要用的角色模型，不调切换接口', async () => {
    const a = writeFakeModel(join(root, 'models'), 'a')
    const b = writeFakeModel(join(root, 'models'), 'b', { loadMs: 1 })
    await manager.synthesize(synthesis(a))
    manager.addExtension(optimize)
    await waitFor(() => manager.status().status === 'stopped')
    await waitFor(() => servers().length === 0)

    const result = await manager.synthesize(synthesis(b))
    expect(readFileSync(readFakeAudio(result.audio).gpt, 'utf8')).toBe(readFileSync(b.gptPath, 'utf8'))
    expect(readFakeSwitches(root)).toEqual([])
    expect(manager.status()).toEqual({ status: 'running', model: 'b' })
  })

  it('没有在跑的推理服务时登记，不会去拉起它', async () => {
    manager.addExtension(optimize)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(manager.status().status).toBe('stopped')
    expect(servers()).toEqual([])
  })

  it('合成进行中登记扩展，这一次合成照常完成，之后才停；下次合成用新配置', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.start(startModel())
    const running = manager.synthesize(synthesis(model, { params: { fake_delay_ms: 500 } }))
    await new Promise((resolve) => setTimeout(resolve, 150))
    manager.addExtension(optimize)
    // 做到一半时旧的推理服务还在。
    expect(manager.status().status).toBe('running')
    const result = await running
    expect(readFakeAudio(result.audio).request).not.toHaveProperty('batch_size')
    await waitFor(() => manager.status().status === 'stopped')
    const next = await manager.synthesize(synthesis(model))
    expect(readFakeAudio(next.audio).request).toMatchObject({ batch_size: 8 })
    expect((await lastService()).vars.FLAG).toBe('on')
  })

  it('配置变了、重启任务还没轮到时来了合成：起服务前自己核对，用新配置', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.start(startModel())
    const queued = manager.synthesize(synthesis(model, { params: { fake_delay_ms: 300 } }))
    manager.addExtension(optimize)
    const after = manager.synthesize(synthesis(model))
    await queued
    const result = await after
    expect(readFakeAudio(result.audio).request).toMatchObject({ batch_size: 8 })
    expect((await lastService()).vars.FLAG).toBe('on')
    expect(servers()).toHaveLength(1)
  })

  it('只改请求参数（启动配置没变）不重启', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    await manager.synthesize(synthesis(model))
    const pid = servers()[0]!.pid
    const revoke = manager.addExtension({ name: 'params-only', requestParams: { batch_size: 2 } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(manager.status().status).toBe('running')
    const result = await manager.synthesize(synthesis(model))
    expect(servers()[0]!.pid).toBe(pid)
    expect(readFakeAudio(result.audio).request).toMatchObject({ batch_size: 2 })
    revoke()
  })

  it('请求参数冲突时以 Cyrano 的为准：speed_factor、必填的几项、调用方给的 params 都盖掉扩展的', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    manager.addExtension({
      name: 'greedy',
      requestParams: { speed_factor: 3, text: '被盖掉', text_lang: 'en', streaming_mode: true, batch_size: 8, top_k: 99 },
    })
    const result = await manager.synthesize(synthesis(model, { options: { speed: 1.2 }, params: { top_k: 5 } }))
    expect(readFakeAudio(result.audio).request).toMatchObject({
      speed_factor: 1.2,
      text: '你好',
      text_lang: 'zh',
      streaming_mode: false,
      top_k: 5,
      batch_size: 8,
    })
  })

  it('没给语速时，扩展给的 speed_factor 照样生效（Cyrano 没传这一项）', async () => {
    const model = writeFakeModel(join(root, 'models'), 'a')
    manager.addExtension({ name: 'speedy', requestParams: { speed_factor: 1.5 } })
    const result = await manager.synthesize(synthesis(model))
    expect(readFakeAudio(result.audio).request).toMatchObject({ speed_factor: 1.5 })
  })

  it('管理器关闭后再登记、撤销，不报错也不再动推理服务', async () => {
    const revoke = manager.addExtension(optimize)
    await manager.dispose()
    expect(() => revoke()).not.toThrow()
    expect(() => manager.addExtension({ name: 'late' })).not.toThrow()
    expect(servers()).toEqual([])
  })
})
