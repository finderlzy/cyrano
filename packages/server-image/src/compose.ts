// 编排覆盖文件：没装 NVIDIA 容器工具包的机器用。
// 编排文件里计算容器用“显卡预留”要显卡，那需要容器工具包；没有它时，改成直接挂设备文件和驱动库（与单独起计算容器的做法一样）。
import type { GpuSetup } from '@cyrano/compute-image'

export function devicesOverride(setup: GpuSetup): string {
  if (!setup.devices.length) throw new Error('没有找到显卡设备（/dev/nvidiactl 等）：这台机器没有可用的 NVIDIA 驱动，装好驱动，或装 NVIDIA 容器工具包后直接用 compose.yaml')
  const lines = [
    '# 由 pnpm compose:devices 生成：没装 NVIDIA 容器工具包时，用它和 compose.yaml 一起起。',
    '# 里面是这台机器的设备文件和驱动库路径，换机器要重新生成，不要提交。',
    'services:',
    '  compute:',
    '    deploy: !reset null',
    '    devices:',
    ...setup.devices.map((device) => `      - ${device}`),
    '    volumes:',
    '      - cyrano-compute-cache:/var/cyrano/cache',
    ...setup.mounts.map((mount) => `      - ${mount.host}:${mount.container}:ro`),
  ]
  return `${lines.join('\n')}\n`
}
