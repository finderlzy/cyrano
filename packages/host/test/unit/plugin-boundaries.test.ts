import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function clientFiles(): string[] {
  const plugins = join(process.cwd(), 'packages/plugins')
  return readdirSync(plugins, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tsx'))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => file.includes(`${join('src', 'client')}`))
}

describe('插件代码边界', () => {
  it('客户端部分不引用服务端部分或别的插件包', () => {
    for (const file of clientFiles()) {
      const source = readFileSync(file, 'utf8')
      expect(source, file).not.toMatch(/from ['"][^'"]*\/server['"]/)
      expect(source, file).not.toMatch(/from ['"]@cyrano\/plugin-/)
    }
  })

  // docs/ui.md 第 8 节：导航项只有角色、配音、设置三个插件登记。
  it('只有角色、配音、设置三个插件的客户端部分登记导航项', () => {
    const registering = clientFiles()
      .filter((file) => /\bnav:\s*\{/.test(readFileSync(file, 'utf8')))
      .map((file) => /plugins[\\/]([^\\/]+)[\\/]src/.exec(file)![1])
    expect(registering.sort()).toEqual(['character', 'dubbing', 'settings'])
  })
})
