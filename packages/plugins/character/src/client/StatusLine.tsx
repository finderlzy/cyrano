// 角色列表里每个角色的小状态：各插件各报告一小段（“TTS 2”“变声 1”“训练中”……），这里用“ · ”连起来。
// 都报告完了还一段都没有，就是“未完成”。
import { useRef, useState, type ReactNode } from 'react'
import { useSlotItems, type CharacterSlots } from '@cyrano/client-util'
import type { Character } from '@cyrano/shared'

export function StatusLine({ character, slots, revision }: { character: Character; slots: CharacterSlots; revision: number }) {
  const items = useSlotItems(slots, 'status')
  const [parts, setParts] = useState<Record<string, ReactNode | null>>({})
  const reporters = useRef(new Map<string, (part: ReactNode | null) => void>())
  const reporterFor = (id: string) => {
    let reporter = reporters.current.get(id)
    if (!reporter) {
      reporter = (part) => setParts((old) => (old[id] === part ? old : { ...old, [id]: part }))
      reporters.current.set(id, reporter)
    }
    return reporter
  }

  const shown = items.filter((item) => parts[item.id])
  const reported = items.every((item) => parts[item.id] !== undefined)

  return (
    <span className="status-line" data-testid={`character-status-${character.id}`}>
      {items.map((item) => (
        <item.component key={item.id} character={character} revision={revision} report={reporterFor(item.id)} />
      ))}
      {shown.map((item, index) => (
        <span key={item.id} className="status-part" data-testid={`character-status-${character.id}-${item.id}`}>
          {index > 0 ? ' · ' : null}
          {parts[item.id]}
        </span>
      ))}
      {reported && !shown.length ? <span data-testid={`character-status-${character.id}-empty`}>未完成</span> : null}
    </span>
  )
}
