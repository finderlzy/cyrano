// 设置页：只排版，里面的块（计算环境、插件……）都由别的插件放进来。
import { useEffect, useState } from 'react'
import type { SettingsBlocks } from '@cyrano/client-util'

export function SettingsPage({ blocks }: { blocks: SettingsBlocks }) {
  const [, setVersion] = useState(0)
  useEffect(() => blocks.subscribe(() => setVersion((value) => value + 1)), [blocks])
  const list = blocks.list()

  return (
    <section className="page" data-testid="settings-page">
      <header className="page-header">
        <h1>设置</h1>
      </header>
      {list.map((block) => (
        <block.component key={block.id} />
      ))}
      {!list.length ? <p className="muted">现在没有可以设置的东西。</p> : null}
    </section>
  )
}
