// 没装 NVIDIA 容器工具包的机器用的编排覆盖文件：去掉显卡预留，改成挂设备文件和驱动库。
import { describe, expect, it } from 'vitest'
import { devicesOverride } from '../../src/compose'

describe('挂设备文件的覆盖文件', () => {
  it('去掉计算容器的显卡预留，加上设备和只读的驱动库', () => {
    const text = devicesOverride({
      devices: ['/dev/nvidiactl', '/dev/nvidia0'],
      mounts: [{ host: '/usr/lib/x86_64-linux-gnu/libcuda.so.595', container: '/usr/lib/x86_64-linux-gnu/libcuda.so.1' }],
    })
    expect(text).toContain('compute:')
    expect(text).toContain('deploy: !reset null')
    expect(text).toContain('- /dev/nvidiactl')
    expect(text).toContain('- /dev/nvidia0')
    expect(text).toContain('- /usr/lib/x86_64-linux-gnu/libcuda.so.595:/usr/lib/x86_64-linux-gnu/libcuda.so.1:ro')
    // 服务器容器不动。
    expect(text).not.toContain('server:')
  })

  it('Arch 的驱动库来自 /usr/lib，容器里仍是 Ubuntu 的路径', () => {
    const text = devicesOverride({
      devices: ['/dev/nvidiactl'],
      mounts: [{ host: '/usr/lib/libcuda.so.620.85.02', container: '/usr/lib/x86_64-linux-gnu/libcuda.so.1' }],
    })
    expect(text).toContain('- /usr/lib/libcuda.so.620.85.02:/usr/lib/x86_64-linux-gnu/libcuda.so.1:ro')
  })

  it('WSL2 下带 /dev/dxg 和只读的驱动库目录', () => {
    const text = devicesOverride({
      devices: ['/dev/dxg'],
      mounts: [{ host: '/usr/lib/wsl/lib', container: '/usr/lib/wsl/lib' }],
    })
    expect(text).toContain('- /dev/dxg')
    expect(text).toContain('- /usr/lib/wsl/lib:/usr/lib/wsl/lib:ro')
  })

  it('没有显卡设备时不能生成：免得悄悄起一个没有显卡的计算容器', () => {
    expect(() => devicesOverride({ devices: [], mounts: [] })).toThrow(/没有找到显卡设备/)
  })
})
