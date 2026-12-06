// 页面按目录加载每个带界面的插件，镜像里却只给页面声明过的依赖装包：
// 带界面的插件都要写进页面的依赖，否则打镜像时找不到它们用的 react 等包。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const read = (path: string) => JSON.parse(readFileSync(root + path, 'utf8'))

describe('页面的依赖', () => {
  it('包含每个带界面的插件', () => {
    const web = read('apps/web/package.json').dependencies
    const clients = readdirSync(root + 'packages/plugins')
      .filter((name) => existsSync(`${root}packages/plugins/${name}/src/client/index.tsx`))
      .map((name) => read(`packages/plugins/${name}/package.json`).name)
    expect(clients.filter((name) => !(name in web))).toEqual([])
  })
})
