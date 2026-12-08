// 计算容器的地址怎么定：设置页保存的（plugins.json 里 compute 的 url）最优先，其次是代码里给的，其次是环境变量（服务器容器里由编排文件给），最后是本机的默认地址。
// 这里只测交给计算端插件的两个来源：url 是部署时给的，saved 是设置页保存的；谁优先由计算端插件决定。
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinPlugins, resolveRuntimePaths, type HostEnv } from '@cyrano/host'

const env: HostEnv = { dataDir: '/tmp/d', paths: resolveRuntimePaths({ rootDir: '/tmp' }), webDist: null }

function computeUrl(options: Parameters<typeof createBuiltinPlugins>[0], settings: Record<string, unknown> = {}) {
  const compute = createBuiltinPlugins(options).find((item) => item.manifest.name === 'compute')!
  const config = compute.config!(env, settings) as { url?: string; saved?: string }
  return { configured: config.url, saved: config.saved }
}

afterEach(() => {
  delete process.env.CYRANO_COMPUTE_URL
})

describe('计算容器的地址', () => {
  it('什么都没给：不指定，由计算端用本机的默认地址', () => {
    expect(computeUrl({})).toEqual({ configured: undefined, saved: undefined })
  })

  it('环境变量 CYRANO_COMPUTE_URL 给了就是部署时给的地址', () => {
    process.env.CYRANO_COMPUTE_URL = 'http://compute:3300'
    expect(computeUrl({}).configured).toBe('http://compute:3300')
  })

  it('代码里给的比环境变量优先；设置页保存的另外传给计算端插件，由它排在最前', () => {
    process.env.CYRANO_COMPUTE_URL = 'http://compute:3300'
    expect(computeUrl({ compute: { url: 'http://127.0.0.1:1' } }).configured).toBe('http://127.0.0.1:1')
    expect(computeUrl({ compute: { url: 'http://127.0.0.1:1' } }, { url: 'http://gpu.example:3300#abc' })).toEqual({
      configured: 'http://127.0.0.1:1',
      saved: 'http://gpu.example:3300#abc',
    })
  })

  it('保存地址时写进插件配置文件的 compute.url，清掉时删掉那一项', () => {
    const calls: unknown[] = []
    const compute = createBuiltinPlugins({}).find((item) => item.manifest.name === 'compute')!
    const config = compute.config!({ ...env, saveSettings: (...args) => calls.push(args) }, {}) as { persist: (saved: string | null) => void }
    config.persist('http://gpu.example:3300#abc')
    config.persist(null)
    expect(calls).toEqual([
      ['compute', 'url', 'http://gpu.example:3300#abc'],
      ['compute', 'url', null],
    ])
  })
})
