// 计算容器的地址怎么定：插件设置里的 url 最优先，其次是代码里给的，其次是环境变量（服务器容器里由编排文件给），最后是本机的默认地址。
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinPlugins, resolveRuntimePaths, type HostEnv } from '@cyrano/host'

const env: HostEnv = { dataDir: '/tmp/d', paths: resolveRuntimePaths({ rootDir: '/tmp' }), webDist: null }

function computeUrl(options: Parameters<typeof createBuiltinPlugins>[0], settings: Record<string, unknown> = {}) {
  const compute = createBuiltinPlugins(options).find((item) => item.manifest.name === 'compute')!
  return (compute.config!(env, settings) as { url?: string }).url
}

afterEach(() => {
  delete process.env.CYRANO_COMPUTE_URL
})

describe('计算容器的地址', () => {
  it('什么都没给：不指定，由计算端用本机的默认地址', () => {
    expect(computeUrl({})).toBeUndefined()
  })

  it('环境变量 CYRANO_COMPUTE_URL 给了就用它', () => {
    process.env.CYRANO_COMPUTE_URL = 'http://compute:3300'
    expect(computeUrl({})).toBe('http://compute:3300')
  })

  it('代码里给的比环境变量优先，插件设置比两者都优先', () => {
    process.env.CYRANO_COMPUTE_URL = 'http://compute:3300'
    expect(computeUrl({ compute: { url: 'http://127.0.0.1:1' } })).toBe('http://127.0.0.1:1')
    expect(computeUrl({ compute: { url: 'http://127.0.0.1:1' } }, { url: 'http://gpu.example:3300' })).toBe('http://gpu.example:3300')
    expect(computeUrl({}, { url: 'http://gpu.example:3300' })).toBe('http://gpu.example:3300')
  })
})
