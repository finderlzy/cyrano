// 插件资源位于各插件包内（服务器容器里也是这个布局）。
// 这里只验证定位规则，不依赖具体某个脚本。
import { afterEach, describe, expect, it } from 'vitest'
import { pluginAsset } from '@cyrano/server-util'

afterEach(() => {
  delete process.env.CYRANO_ASSETS_DIR
})

describe('插件资源定位', () => {
  it('开发时从 packages/plugins/<插件名>/ 下取', () => {
    expect(pluginAsset('asr', 'scripts/asr.py')).toMatch(/packages\/plugins\/asr\/scripts\/asr\.py$/)
  })

  it('不再有安装包目录：设了 CYRANO_ASSETS_DIR 也一样从插件包内取', async () => {
    process.env.CYRANO_ASSETS_DIR = '/nowhere'
    expect(pluginAsset('asr', 'scripts/asr.py')).toMatch(/packages\/plugins\/asr\/scripts\/asr\.py$/)
  })
})
