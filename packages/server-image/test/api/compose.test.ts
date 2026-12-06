// 编排文件，对着 docs/dubbing.md 3.7 节：一份文件起服务器容器和计算容器。
// 用 docker compose 自己展开后检查，不看原文：服务器只开到本机，用户数据在命名卷里，计算容器不挂用户数据卷，只有模型缓存卷。
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))

interface Compose {
  services: Record<string, any>
  volumes: Record<string, { name: string }>
}

const config = (...files: string[]): Compose =>
  JSON.parse(
    execFileSync('docker', ['compose', ...files.flatMap((file) => ['-f', file]), 'config', '--format', 'json'], { cwd: repo, encoding: 'utf8' }),
  )

describe('compose.yaml', () => {
  const compose = config('compose.yaml')

  it('两个服务：server 和 compute', () => {
    expect(Object.keys(compose.services).sort()).toEqual(['compute', 'server'])
  })

  it('服务器容器只在本机的 3000 端口上开放；计算容器不对外开放', () => {
    const ports = compose.services.server.ports
    expect(ports).toEqual([expect.objectContaining({ host_ip: '127.0.0.1', published: '3000', target: 3000 })])
    expect(compose.services.compute.ports).toBeUndefined()
  })

  it('服务器容器用命名卷放用户数据，不是宿主上的目录', () => {
    const mounts = compose.services.server.volumes
    expect(mounts).toEqual([expect.objectContaining({ type: 'volume', source: 'cyrano-data', target: '/data' })])
    expect(compose.volumes['cyrano-data']!.name).toBe('cyrano-data')
  })

  it('计算容器不挂用户数据卷，也没有任何宿主目录，只有模型缓存卷', () => {
    const mounts = compose.services.compute.volumes
    expect(mounts).toEqual([expect.objectContaining({ type: 'volume', source: 'cyrano-compute-cache', target: '/var/cyrano/cache' })])
    expect(mounts.some((mount: { type: string }) => mount.type === 'bind')).toBe(false)
    expect(mounts.some((mount: { source: string }) => mount.source === 'cyrano-data')).toBe(false)
  })

  it('服务器容器按服务名找计算容器，计算容器要显卡', () => {
    expect(compose.services.server.environment.CYRANO_COMPUTE_URL).toBe('http://compute:3300')
    expect(compose.services.server.depends_on).toHaveProperty('compute')
    const devices = compose.services.compute.deploy.resources.reservations.devices
    expect(devices).toEqual([expect.objectContaining({ driver: 'nvidia', capabilities: ['gpu'] })])
  })

  it('两个镜像都从 Docker Hub 拉，版本号写死', () => {
    expect(compose.services.server.image).toMatch(/^finderlzy\/cyrano-server:\d+\.\d+\.\d+$/)
    expect(compose.services.compute.image).toMatch(/^finderlzy\/cyrano-compute:\d+\.\d+\.\d+$/)
    expect(compose.services.server.image.split(':')[1]).toBe(compose.services.compute.image.split(':')[1])
  })

  it('两个容器都会随 Docker 自动重启', () => {
    for (const name of ['server', 'compute']) expect(compose.services[name].restart).toBe('unless-stopped')
  })
})
