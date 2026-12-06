// 服务器容器镜像的 Dockerfile，对着 docs/dubbing.md 3.7 节：
// 页面、宿主、数据库、宿主用的 ffmpeg 在里面；用户数据在卷里；三份环境和模型不在里面；不用 root 跑。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const dockerfile = readFileSync(fileURLToPath(new URL('../../Dockerfile', import.meta.url)), 'utf8')
// 先把用反斜杠续行的几行并成一行。
const lines = dockerfile.replace(/\\\n\s*/g, ' ').split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
const has = (pattern: RegExp) => lines.some((line) => pattern.test(line))

describe('服务器容器的 Dockerfile', () => {
  it('基础镜像是本机已有的 node:24-slim，不用显卡相关的镜像', () => {
    expect(lines.filter((line) => /^FROM /.test(line)).every((line) => /^FROM node:24-slim( AS \w+)?$/.test(line))).toBe(true)
    expect(dockerfile).not.toMatch(/nvidia|cuda/i)
  })

  it('装宿主用的 ffmpeg，并带上页面', () => {
    expect(dockerfile).toMatch(/apt-get install[^\n]*ffmpeg/)
    expect(has(/COPY --from=\w+ .*apps\/web\/dist/)).toBe(true)
  })

  it('用户数据放在 /data 卷里，数据库和插件配置都在这里；中间产物另放，不进数据卷', () => {
    expect(has(/^ENV .*CYRANO_DATA_DIR=\/data/)).toBe(true)
    expect(has(/^VOLUME \["?\/data"?\]|^VOLUME \/data/)).toBe(true)
    expect(has(/CYRANO_WORK_DIR=\/var\/cyrano\/work/)).toBe(true)
  })

  it('在容器里监听所有地址（由编排文件只开到本机），用普通用户跑', () => {
    expect(has(/CYRANO_HOST=0\.0\.0\.0/)).toBe(true)
    expect(has(/^USER node$/)).toBe(true)
    expect(has(/^EXPOSE 3000$/)).toBe(true)
    expect(has(/^HEALTHCHECK /)).toBe(true)
  })

  it('不放三份环境和模型：没有 conda、pip、模型文件', () => {
    expect(dockerfile).not.toMatch(/micromamba|conda|pip install|pretrained_models|uvr5|\.ckpt|\.pth/)
  })
})
