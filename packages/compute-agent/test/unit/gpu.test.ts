import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { processEnv, type EnvironmentSpec } from '../../src/environments'
import { archSupported, detectGpu, findDriver, judgeTorch, type TorchCheck } from '../../src/gpu'

let root: string

// 在假的文件系统根里放东西。
const put = (path: string, text = '') => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text)
}
const driver = (dir: string) => put(`${dir}/libcuda.so.1`)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cyrano-gpu-test-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const cacheLine = (path: string) => `\t${'libcuda.so.1'} (libc6,x86-64) => ${path}/libcuda.so.1\n`

describe('找驱动的顺序', () => {
  it('指定了目录就只看这个目录，里面没有就报没找到并说明', async () => {
    driver('/usr/local/nvidia/lib64')
    const found = await findDriver({ root, driverDir: '/mine', ldconfig: async () => '' })
    expect(found).toMatchObject({ found: false, dir: null })
    expect(found.reason).toContain('指定的目录里没有驱动')
    driver('/mine')
    expect(await findDriver({ root, driverDir: '/mine', ldconfig: async () => '' })).toEqual({ found: true, dir: '/mine', reason: null })
  })

  it('系统库缓存里有就不用补目录', async () => {
    driver('/usr/lib/x86_64-linux-gnu')
    put('/etc/ld.so.conf.d/a.conf', '/opt/other\n')
    driver('/opt/other')
    const found = await findDriver({ root, ldconfig: async () => cacheLine('/usr/lib/x86_64-linux-gnu') })
    expect(found).toEqual({ found: true, dir: null, reason: null })
  })

  it('缓存里写着但文件已经不在，或是 32 位的，不算', async () => {
    const stale = `\tlibcuda.so.1 (libc6,x86-64) => /gone/libcuda.so.1\n\tlibcuda.so.1 (libc6) => /usr/lib/libcuda.so.1\n`
    driver('/usr/lib')
    expect((await findDriver({ root, ldconfig: async () => stale, ldLibraryPath: '' })).found).toBe(false)
  })

  it('缓存没有时：配置文件的目录，先于计算端自己的 LD_LIBRARY_PATH，先于常见位置', async () => {
    put('/etc/ld.so.conf.d/nvidia.conf', '# 注释\n/usr/local/nvidia/lib64\n')
    driver('/usr/local/nvidia/lib64')
    driver('/from/env')
    driver('/usr/lib64')
    expect((await findDriver({ root, ldconfig: async () => '', ldLibraryPath: '/nope:/from/env' })).dir).toBe('/usr/local/nvidia/lib64')

    rmSync(join(root, 'etc'), { recursive: true })
    expect((await findDriver({ root, ldconfig: async () => '', ldLibraryPath: '/nope:/from/env' })).dir).toBe('/from/env')

    // 都不在环境变量里时，按常见位置的顺序：/usr/local/nvidia/lib64 先于 /usr/lib64。
    expect((await findDriver({ root, ldconfig: async () => '', ldLibraryPath: '' })).dir).toBe('/usr/local/nvidia/lib64')
    rmSync(join(root, 'usr/local'), { recursive: true })
    expect((await findDriver({ root, ldconfig: async () => '', ldLibraryPath: '' })).dir).toBe('/usr/lib64')
  })

  it('配置文件里的 include 也跟进去', async () => {
    put('/etc/ld.so.conf.d/x.conf', 'include /etc/more/*.conf\n')
    put('/etc/more/one.conf', '/deep/dir\n')
    driver('/deep/dir')
    expect((await findDriver({ root, ldconfig: async () => '', ldLibraryPath: '' })).dir).toBe('/deep/dir')
  })

  it('哪里都没有就是没找到；读不了系统库缓存也不抛错', async () => {
    const found = await findDriver({
      root,
      ldconfig: async () => {
        throw new Error('no ldconfig')
      },
      ldLibraryPath: '',
    })
    expect(found).toEqual({ found: false, dir: null, reason: null })
  })
})

describe('驱动目录并进子进程的环境变量', () => {
  const spec: EnvironmentSpec = { python: '/env/bin/python', root: '/env', vars: { LD_LIBRARY_PATH: '/env/lib' } }

  it('接在环境自己设的 LD_LIBRARY_PATH 后面', () => {
    const { env } = processEnv(spec, { home: '/h', tmp: '/t', driverDir: '/drv' })
    expect(env.LD_LIBRARY_PATH).toBe('/env/lib:/drv')
  })

  it('环境没设就只有驱动目录；已经在里面就不重复；不给就不加', () => {
    const plain: EnvironmentSpec = { python: '/env/bin/python', root: '/env' }
    expect(processEnv(plain, { home: '/h', tmp: '/t', driverDir: '/drv' }).env.LD_LIBRARY_PATH).toBe('/drv')
    expect(processEnv(spec, { home: '/h', tmp: '/t', driverDir: '/env/lib' }).env.LD_LIBRARY_PATH).toBe('/env/lib')
    expect(processEnv(plain, { home: '/h', tmp: '/t' }).env.LD_LIBRARY_PATH).toBeUndefined()
  })

  it('计算端自己的 LD_LIBRARY_PATH 不传下去', () => {
    const saved = process.env.LD_LIBRARY_PATH
    process.env.LD_LIBRARY_PATH = '/kaggle/conflicting'
    try {
      const plain: EnvironmentSpec = { python: '/env/bin/python', root: '/env' }
      expect(processEnv(plain, { home: '/h', tmp: '/t', driverDir: '/drv' }).env.LD_LIBRARY_PATH).toBe('/drv')
    } finally {
      if (saved === undefined) delete process.env.LD_LIBRARY_PATH
      else process.env.LD_LIBRARY_PATH = saved
    }
  })
})

describe('算力是否被 torch 支持', () => {
  it('同一代里不高于显卡的 sm 或不高于显卡的 compute 才算', () => {
    const archs = ['sm_70', 'sm_75', 'sm_80', 'sm_90', 'sm_100', 'sm_120', 'compute_120']
    expect(archSupported([6, 0], archs)).toBe(false)
    expect(archSupported([7, 5], archs)).toBe(true)
    expect(archSupported([8, 6], archs)).toBe(true)
    expect(archSupported([12, 1], archs)).toBe(true)
    expect(archSupported([6, 0], ['sm_61'])).toBe(false)
    expect(archSupported([6, 1], ['sm_60'])).toBe(true)
  })

  it('torch 报的事实判断成结果', () => {
    expect(judgeTorch({ torch: false })).toEqual({ noTorch: true })
    const bad = judgeTorch({ torch: true, version: '2.11', available: false, warnings: ['The NVIDIA driver on your system is too old'] }) as { reason: string }
    expect(bad.reason).toContain('too old')
    const old = judgeTorch({ torch: true, version: '2.11', available: true, name: 'Tesla P100', capability: [6, 0], archs: ['sm_70'] }) as { reason: string }
    expect(old.reason).toContain('Tesla P100')
    expect(old.reason).toContain('6.0')
    expect(judgeTorch({ torch: true, version: '2.11', available: true, name: 'x', capability: [8, 0], archs: ['sm_80'] })).toEqual({ ok: true })
  })
})

describe('显卡状态', () => {
  const tool: EnvironmentSpec = { python: process.execPath, root }
  const nodeEnvs = { tool }

  it('没有设备是 none，不会去找驱动', async () => {
    const detection = detectGpu(nodeEnvs, { root, ldconfig: async () => cacheLine('/x') })
    await detection.settled
    expect(detection.status()).toEqual({ state: 'none', driverDir: null, reason: null })
  })

  it('有设备但找不到驱动是 driver_missing', async () => {
    put('/dev/nvidia0')
    const detection = detectGpu(nodeEnvs, { root, ldconfig: async () => '', ldLibraryPath: '' })
    await detection.settled
    expect(detection.status()).toEqual({ state: 'driver_missing', driverDir: null, reason: null })
    expect(detection.driverDir()).toBeNull()
  })

  it('只有 nvidiactl 也算有设备；指定目录没有驱动时带原因', async () => {
    put('/dev/nvidiactl')
    const detection = detectGpu(nodeEnvs, { root, driverDir: '/mine', ldconfig: async () => '' })
    await detection.settled
    expect(detection.status().state).toBe('driver_missing')
    expect(detection.status().reason).toContain('指定的目录里没有驱动')
  })

  it('只有 /dev/dxg（WSL2）也算有设备，会继续找驱动', async () => {
    put('/dev/dxg')
    driver('/usr/lib/wsl/lib')
    const envs: Array<Record<string, string>> = []
    const detection = detectGpu(nodeEnvs, {
      root,
      ldconfig: async () => '',
      ldLibraryPath: '',
      check: async (_python, env) => {
        envs.push(env)
        return { ok: true }
      },
    })
    await detection.settled
    expect(detection.status()).toEqual({ state: 'ready', driverDir: '/usr/lib/wsl/lib', reason: null })
    expect(envs[0]!.LD_LIBRARY_PATH).toBe('/usr/lib/wsl/lib')
  })

  it('找到驱动后先是 checking，试完是 ready；试的时候用的是带驱动目录的环境变量', async () => {
    put('/dev/nvidia0')
    driver('/usr/local/nvidia/lib64')
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const seen: Array<Record<string, string>> = []
    const withVars: EnvironmentSpec = { ...tool, vars: { LD_LIBRARY_PATH: '/env/lib' } }
    const detection = detectGpu(
      { tool: withVars },
      {
        root,
        ldconfig: async () => '',
        ldLibraryPath: '/kaggle/other',
        check: async (_python, env) => {
          seen.push(env)
          await gate
          return { ok: true }
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(detection.status()).toEqual({ state: 'checking', driverDir: '/usr/local/nvidia/lib64', reason: null })
    release()
    await detection.settled
    expect(detection.status()).toEqual({ state: 'ready', driverDir: '/usr/local/nvidia/lib64', reason: null })
    expect(seen[0]!.LD_LIBRARY_PATH).toBe('/env/lib:/usr/local/nvidia/lib64')
  })

  it('torch 用不了是 unusable 并带原因；没有 torch 的环境跳过，换下一份试', async () => {
    put('/dev/nvidia0')
    put('/lib/x/libcuda.so.1')
    const calls: string[] = []
    const detection = detectGpu(
      { a: { python: process.execPath, root }, b: { python: process.execPath, root, vars: { WHO: 'b' } } },
      {
        root,
        driverDir: '/lib/x',
        check: async (_python, env): Promise<TorchCheck> => {
          calls.push(env.WHO ?? 'a')
          return env.WHO === 'b' ? { ok: false, reason: '显卡太老' } : { noTorch: true }
        },
      },
    )
    await detection.settled
    expect(calls).toEqual(['a', 'b'])
    expect(detection.status()).toEqual({ state: 'unusable', driverDir: '/lib/x', reason: '显卡太老' })
  })

  it('不可用的环境不用来检查；检查函数抛错落成 unusable', async () => {
    put('/dev/nvidia0')
    driver('/d')
    const calls: string[] = []
    const detection = detectGpu(
      { gone: { python: join(root, 'missing'), root }, ok: { python: process.execPath, root } },
      {
        root,
        driverDir: '/d',
        check: async (python) => {
          calls.push(python)
          throw new Error('炸了')
        },
      },
    )
    await detection.settled
    expect(calls).toEqual([process.execPath])
    expect(detection.status()).toMatchObject({ state: 'unusable', reason: expect.stringContaining('炸了') })
  })

  it('CYRANO_COMPUTE_GPU 覆盖：1 直接 ready 不检查，0 直接 none', async () => {
    const check = async (): Promise<TorchCheck> => {
      throw new Error('不该检查')
    }
    const on = detectGpu(nodeEnvs, { root, override: true, check, ldconfig: async () => '', ldLibraryPath: '' })
    await on.settled
    expect(on.status()).toEqual({ state: 'ready', driverDir: null, reason: null })

    driver('/usr/lib64')
    const found = detectGpu(nodeEnvs, { root, override: true, check, ldconfig: async () => '', ldLibraryPath: '' })
    await found.settled
    expect(found.driverDir()).toBe('/usr/lib64')

    put('/dev/nvidia0')
    const off = detectGpu(nodeEnvs, { root, override: false, check, ldconfig: async () => '', ldLibraryPath: '' })
    await off.settled
    expect(off.status().state).toBe('none')
    expect(off.driverDir()).toBeNull()
  })
})
