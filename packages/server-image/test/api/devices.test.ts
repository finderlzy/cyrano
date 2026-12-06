// 覆盖文件和 compose.yaml 合并后，docker compose 展开的结果：计算容器没有显卡预留，有设备和只读挂载，
// 模型缓存卷还在，仍然没有用户数据卷。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { devicesOverride } from '../../src/compose'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))

describe('合并覆盖文件', () => {
  it('计算容器改成挂设备文件，用户数据卷仍然不在里面', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyrano-devices-'))
    try {
      const file = join(dir, 'compose.devices.yaml')
      writeFileSync(
        file,
        devicesOverride({
          devices: ['/dev/nvidiactl', '/dev/nvidia0'],
          mounts: [{ host: '/usr/bin/nvidia-smi', container: '/usr/bin/nvidia-smi' }],
        }),
      )
      const merged = JSON.parse(
        execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', file, 'config', '--format', 'json'], { cwd: repo, encoding: 'utf8' }),
      )
      const compute = merged.services.compute
      expect(compute.deploy).toBeUndefined()
      expect(compute.devices.map((device: { source: string; target: string }) => [device.source, device.target])).toEqual([
        ['/dev/nvidiactl', '/dev/nvidiactl'],
        ['/dev/nvidia0', '/dev/nvidia0'],
      ])
      const targets = compute.volumes.map((mount: { target: string }) => mount.target)
      expect(targets).toEqual(expect.arrayContaining(['/var/cyrano/cache', '/usr/bin/nvidia-smi']))
      expect(compute.volumes.some((mount: { source: string }) => mount.source === 'cyrano-data')).toBe(false)
      expect(compute.volumes.find((mount: { target: string }) => mount.target === '/usr/bin/nvidia-smi').read_only).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
