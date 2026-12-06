import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRuntimePaths } from '@cyrano/host/paths'

describe('运行时目录', () => {
  it('以根目录展开各项内容', () => {
    const paths = resolveRuntimePaths({ rootDir: '/srv/cyrano' })
    expect(paths).toEqual({
      root: resolve('/srv/cyrano'),
      data: resolve('/srv/cyrano/data'),
      work: resolve('/srv/cyrano/work'),
    })
  })

  it('不再有装环境用的目录：GSV 源码、环境、工具、模型都在计算容器的镜像里', () => {
    const paths = resolveRuntimePaths({ rootDir: '/srv/cyrano' })
    for (const name of ['gsv', 'environment', 'tools', 'models']) expect(paths).not.toHaveProperty(name)
  })

  it('数据目录可以单独指定，其余仍跟随根目录', () => {
    const paths = resolveRuntimePaths({ rootDir: '/srv/cyrano', dataDir: '/mnt/data' })
    expect(paths.root).toBe(resolve('/srv/cyrano'))
    expect(paths.data).toBe(resolve('/mnt/data'))
    expect(paths.work).toBe(resolve('/srv/cyrano/work'))
  })

  it('只给数据目录时以它的上级为根目录', () => {
    const paths = resolveRuntimePaths({ dataDir: '/mnt/cyrano-data' })
    expect(paths.root).toBe(resolve('/mnt'))
    expect(paths.work).toBe(resolve('/mnt/work'))
  })
})
