// 不装 NVIDIA 容器工具包也能用显卡：把设备文件和宿主驱动的几个库直接挂进去。
// 这里用假的文件系统验证挑哪些文件；本机真实的显卡由里程碑 1 的真实验证覆盖。
import { describe, expect, it } from 'vitest'
import { gpuArgs, gpuSetup, type GpuFs } from '../../src/index'

const LIB = '/usr/lib/x86_64-linux-gnu'
function fakeFs(present: string[], libs: string[]): GpuFs {
  return { exists: (path) => present.includes(path), list: () => libs }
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

  it('没有显卡就什么都不挂，容器照样能起', () => {
    expect(gpuSetup(fakeFs([], []))).toEqual({ devices: [], mounts: [] })
    expect(gpuArgs(fakeFs([], []))).toEqual([])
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
