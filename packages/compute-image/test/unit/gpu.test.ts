// 不装 NVIDIA 容器工具包也能用显卡：把设备文件和宿主驱动的几个库直接挂进去。
// 这里用假的文件系统验证挑哪些文件；本机真实的显卡由里程碑 1 的真实验证覆盖。
import { describe, expect, it } from 'vitest'
import { gpuArgs, gpuSetup, type GpuFs } from '../../src/index'

const LIB = '/usr/lib/x86_64-linux-gnu'
// libs 是 Ubuntu 目录里的库；byDir 按目录给库，用来模拟别的发行版布局。
function fakeFs(present: string[], libs: string[], byDir: Record<string, string[]> = {}): GpuFs {
  return { exists: (path) => present.includes(path), list: (dir) => byDir[dir] ?? (dir === LIB ? libs : []) }
}

describe('显卡设备和驱动库', () => {
  const fs = fakeFs(
    ['/dev/nvidiactl', '/dev/nvidia0', '/dev/nvidia-uvm', '/usr/bin/nvidia-smi'],
    ['libcuda.so.1', 'libcuda.so.595.58.03', 'libnvidia-ml.so.595.58.03', 'libnvidia-ml.so.1', 'libnvidia-nvvm.so.595.58.03', 'libm.so.6'],
  )

  it('挑出存在的设备文件，驱动库只挑带完整版本号的真文件，挂成容器里的 .so.1', () => {
    const setup = gpuSetup(fs)
    expect(setup.devices).toEqual(['/dev/nvidiactl', '/dev/nvidia0', '/dev/nvidia-uvm'])
    expect(setup.mounts).toEqual([
      { host: '/usr/bin/nvidia-smi', container: '/usr/bin/nvidia-smi' },
      { host: `${LIB}/libcuda.so.595.58.03`, container: `${LIB}/libcuda.so.1` },
      { host: `${LIB}/libnvidia-ml.so.595.58.03`, container: `${LIB}/libnvidia-ml.so.1` },
      { host: `${LIB}/libnvidia-nvvm.so.595.58.03`, container: `${LIB}/libnvidia-nvvm.so.1` },
    ])
  })

  it('Arch 的驱动库直接在 /usr/lib（没有 x86_64-linux-gnu）：从那里挂，容器里仍是 .so.1', () => {
    const arch = fakeFs(['/dev/nvidiactl', '/usr/bin/nvidia-smi'], [], {
      '/usr/lib': ['libcuda.so.1', 'libcuda.so.620.85.02', 'libnvidia-ml.so.620.85.02', 'libm.so.6'],
    })
    expect(gpuSetup(arch).mounts).toEqual([
      { host: '/usr/bin/nvidia-smi', container: '/usr/bin/nvidia-smi' },
      { host: '/usr/lib/libcuda.so.620.85.02', container: `${LIB}/libcuda.so.1` },
      { host: '/usr/lib/libnvidia-ml.so.620.85.02', container: `${LIB}/libnvidia-ml.so.1` },
    ])
  })

  it('Ubuntu 目录优先；只有 /usr/lib64 有驱动库时从 lib64 挂', () => {
    const both = fakeFs(['/dev/nvidiactl'], ['libcuda.so.595.58.03'], { '/usr/lib': ['libcuda.so.1.2.3'] })
    expect(gpuSetup(both).mounts).toEqual([{ host: `${LIB}/libcuda.so.595.58.03`, container: `${LIB}/libcuda.so.1` }])
    const lib64 = fakeFs(['/dev/nvidiactl'], [], { '/usr/lib64': ['libnvidia-ml.so.550.1.2'] })
    expect(gpuSetup(lib64).mounts).toEqual([{ host: '/usr/lib64/libnvidia-ml.so.550.1.2', container: `${LIB}/libnvidia-ml.so.1` }])
  })

  it('没有显卡就什么都不挂，容器照样能起', () => {
    expect(gpuSetup(fakeFs([], []))).toEqual({ devices: [], mounts: [] })
    expect(gpuArgs(fakeFs([], []))).toEqual([])
  })

  it('WSL2 下没有 /dev/nvidiactl 时挂 /dev/dxg 和整个驱动库目录', () => {
    const wsl = fakeFs(['/dev/dxg', '/usr/lib/wsl/lib'], [])
    expect(gpuSetup(wsl)).toEqual({
      devices: ['/dev/dxg'],
      mounts: [{ host: '/usr/lib/wsl/lib', container: '/usr/lib/wsl/lib' }],
    })
    expect(gpuArgs(wsl)).toEqual(['--device', '/dev/dxg', '-v', '/usr/lib/wsl/lib:/usr/lib/wsl/lib:ro'])
  })

  it('两者都有时仍按 /dev/nvidia* 走', () => {
    expect(gpuSetup(fakeFs(['/dev/nvidiactl', '/dev/nvidia0', '/dev/dxg'], []))).toEqual({
      devices: ['/dev/nvidiactl', '/dev/nvidia0'],
      mounts: [],
    })
  })

  it('docker run 的参数和上面的设备、挂载一一对应，挂载是只读的', () => {
    expect(gpuArgs(fs)).toEqual([
      '--device', '/dev/nvidiactl',
      '--device', '/dev/nvidia0',
      '--device', '/dev/nvidia-uvm',
      '-v', '/usr/bin/nvidia-smi:/usr/bin/nvidia-smi:ro',
      '-v', `${LIB}/libcuda.so.595.58.03:${LIB}/libcuda.so.1:ro`,
      '-v', `${LIB}/libnvidia-ml.so.595.58.03:${LIB}/libnvidia-ml.so.1:ro`,
      '-v', `${LIB}/libnvidia-nvvm.so.595.58.03:${LIB}/libnvidia-nvvm.so.1:ro`,
    ])
  })
})
