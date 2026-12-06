// 角色的存取：只有数据库，不含 HTTP。
// 角色名下的数据集、模型、参考音频、训练记录、推理记录都在各自的插件里，删除时由它们参与连带删除。
import {
  ErrorCodes,
  languages,
  type Character,
  type Language,
  type StagedDeletion,
  type TableHandle,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'

export interface CharacterRow extends Record<string, unknown> {
  id: number
  name: string
  language: string
  note: string
  created_at: string
}

export const characterSchema = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  language TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL`

export function toCharacter(row: CharacterRow): Character {
  return {
    id: row.id,
    name: row.name,
    language: row.language as Language,
    note: row.note,
    createdAt: row.created_at,
  }
}

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (languages as readonly string[]).includes(value)
}

export function invalidLanguage(): AppError {
  return new AppError(422, ErrorCodes.invalidLanguage, '语言只能是 zh（中文）或 ja（日语）', {
    allowed: [...languages],
  })
}

export class CharacterStore {
  constructor(private readonly table: TableHandle<CharacterRow>) {}

  list(): Character[] {
    return this.table.list({ limit: Number.MAX_SAFE_INTEGER, offset: 0 }).map(toCharacter)
  }

  find(id: number): Character | undefined {
    const row = this.table.get(id)
    return row ? toCharacter(row) : undefined
  }

  require(id: number): Character {
    const character = this.find(id)
    if (!character) throw AppError.notFound('角色不存在', ErrorCodes.characterNotFound)
    return character
  }

  create(input: { name: string; language: Language; note: string }): Character {
    return toCharacter(
      this.table.insert({
        name: input.name,
        language: input.language,
        note: input.note,
        created_at: new Date().toISOString(),
      }),
    )
  }

  update(id: number, patch: { name?: string; language?: Language; note?: string }): Character {
    this.require(id)
    const values: Record<string, string> = {}
    if (patch.name !== undefined) values.name = patch.name
    if (patch.language !== undefined) values.language = patch.language
    if (patch.note !== undefined) values.note = patch.note
    if (!Object.keys(values).length) return this.require(id)
    return toCharacter(this.table.update(id, values)!)
  }

  /** 暂存角色自己那一行的删除：行先删掉，撤回时原样放回去，确认时什么也不用做。 */
  stage(id: number): StagedDeletion {
    const row = this.table.get(id)!
    this.table.delete(id)
    return {
      commit: () => undefined,
      rollback: () => {
        this.table.insert(row as never)
      },
    }
  }
}
