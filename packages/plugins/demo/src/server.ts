// 示例插件的后端：一张表、四个接口。
// 它的用途是验证骨架：关掉后接口消失、连接关闭，再打开数据还在。也是写新插件的参照。
import type { Context } from 'cordis'
import { ErrorCodes, type Paginated, type TableHandle } from '@cyrano/shared'
import {
  AppError,
  json,
  noContent,
  parsePagination,
  readJsonObject,
  requireString,
} from '@cyrano/server-util'

// 数据库里的行用下划线命名，接口返回的用驼峰，中间由 toNote 转换。
interface NoteRow extends Record<string, unknown> {
  id: number
  text: string
  created_at: string
}

interface Note {
  id: number
  text: string
  createdAt: string
}

const schema =
  'id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL'

function toNote(row: NoteRow): Note {
  return { id: row.id, text: row.text, createdAt: row.created_at }
}

// 编号不合法和记录不存在，对调用方是一回事，都返回 404。
function parseId(raw: string): number {
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id < 1) {
    throw AppError.notFound('记录不存在', ErrorCodes.demoNoteNotFound)
  }
  return id
}

export const plugin = {
  name: 'demo',
  inject: ['server', 'database'],
  apply(ctx: Context): void {
    // 建表放在启动时。连接归本插件，插件关闭时自动关。
    const table: TableHandle<NoteRow> = ctx.database.defineTable<NoteRow>('demo_notes', schema)
    // 空表时放一条示例，首次打开页面不至于空白。
    if (table.count() === 0) {
      table.insert({
        text: '示例数据：关闭再打开插件后这条记录仍在。',
        created_at: new Date().toISOString(),
      })
    }

    ctx.server.get('/api/demo/notes', async (req, res) => {
      const { page, size } = parsePagination(req.query)
      const items = table
        .list({ limit: size, offset: (page - 1) * size, orderBy: 'id', direction: 'desc' })
        .map(toNote)
      const body: Paginated<Note> = { items, page, size, total: table.count() }
      json(res, 200, body)
    })

    ctx.server.post('/api/demo/notes', async (req, res) => {
      const body = await readJsonObject(req)
      const text = requireString(body, 'text', 'text 不能为空')
      const row = table.insert({ text, created_at: new Date().toISOString() })
      json(res, 201, toNote(row))
    })

    ctx.server.get('/api/demo/notes/:id', async (req, res) => {
      const id = parseId((req.params as { id: string }).id)
      const row = table.get(id)
      if (!row) throw AppError.notFound('记录不存在', ErrorCodes.demoNoteNotFound)
      json(res, 200, toNote(row))
    })

    ctx.server.delete('/api/demo/notes/:id', async (req, res) => {
      const id = parseId((req.params as { id: string }).id)
      if (!table.delete(id)) {
        throw AppError.notFound('记录不存在', ErrorCodes.demoNoteNotFound)
      }
      noContent(res)
    })
  },
}
