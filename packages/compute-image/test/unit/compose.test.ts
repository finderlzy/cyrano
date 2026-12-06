// 本机打好的镜像要打上编排文件里的名字：从编排文件里按服务找 image。
import { describe, expect, it } from 'vitest'
import { composeImage } from '../../src/compose'

describe('编排文件里的镜像名', () => {
  it('按服务找 image，不会串到别的服务', () => {
    const text = 'services:\n  server:\n    ports:\n      - "3000:3000"\n    image: a/server:1.0\n\n  compute:\n    image: a/compute:1.0\n'
    expect(composeImage('server', text)).toBe('a/server:1.0')
    expect(composeImage('compute', text)).toBe('a/compute:1.0')
  })

  it('仓库里的编排文件：两个服务都有', () => {
    expect(composeImage('server')).toMatch(/cyrano-server:/)
    expect(composeImage('compute')).toMatch(/cyrano-compute:/)
  })

  it('找不到就报错', () => {
    expect(() => composeImage('server', 'services:\n  compute:\n    image: x\n')).toThrow('server')
  })
})
