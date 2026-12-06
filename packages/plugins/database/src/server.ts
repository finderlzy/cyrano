// 数据库服务：所有插件共用一个数据库文件，但各用各的连接。
// 这样关掉一个插件时只关它自己的连接，不影响别人，数据留在文件里。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Service, type Context, type Fiber } from 'cordis'
import type {
  DatabaseService,
  MigrationResult,
  SchemaEditor,
  SchemaStep,
  SqlValue,
  TableFindOptions,
  TableHandle,
  TableListOptions,
} from '@cyrano/shared'

export interface DatabasePluginConfig {
  file: string
}

/** 一个插件名下的连接，以及它建过的表。 */
interface OwnerConnection {
  db: DatabaseSync
  tables: Set<string>
  closed: boolean
  /** 当前事务嵌套了几层，0 表示不在事务里。 */
  depth: number
}

// 表名和列名会直接拼进语句，所以只放行最保守的写法，杜绝注入。
const TABLE_NAME = /^[a-z][a-z0-9_]*$/
const COLUMN_NAME = /^[a-z][a-z0-9_]*$/

// 把查询结果转成普通对象，调用方拿到后可以放心展开和转成文本。
function plain(row: unknown): Record<string, unknown> | undefined {
  if (row === undefined || row === null) return undefined
  return { ...(row as Record<string, unknown>) }
}

// 条件只允许“列等于值”，列名校验后拼进语句，值走占位符。
function whereClause(where: Record<string, SqlValue>): { sql: string; params: SqlValue[] } {
  const keys = Object.keys(where)
  if (!keys.length) throw new Error('条件不能为空')
  for (const key of keys) {
    if (!COLUMN_NAME.test(key)) throw new Error(`列名不合法：${key}`)
  }
  return {
    sql: keys.map((key) => `"${key}" = ?`).join(' AND '),
    params: keys.map((key) => where[key] as SqlValue),
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!TABLE_NAME.test(table)) throw new Error(`表名不合法：${table}`)
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).some((item) => item.name === column)
}

export class SqliteDatabaseService extends Service implements DatabaseService {
  // 每个插件的作用域对应一条连接。
  private readonly connections = new Map<Fiber, OwnerConnection>()
  private readonly file: string
  private readonly main: DatabaseSync

  constructor(ctx: Context, file: string) {
    super(ctx, 'database')
    this.file = file
    mkdirSync(dirname(file), { recursive: true })
    // 主连接只用来设置数据库文件的日志模式，不给插件用。
    // 这个模式下，多条连接同时访问同一个文件不容易互相卡住。
    this.main = new DatabaseSync(file, { timeout: 5000 })
    this.main.exec('PRAGMA journal_mode = WAL')
    this.main.exec('PRAGMA foreign_keys = ON')
    // 各插件的表结构版本：一个插件一行。
    this.main.exec('CREATE TABLE IF NOT EXISTS "_schema_versions" (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)')
    // 数据库插件自己被关时：关掉所有连接。
    this.ctx.effect(() => () => {
      for (const entry of this.connections.values()) this.closeConnection(entry)
      this.connections.clear()
      this.main.close()
    }, 'database.main-connection')
  }

  get openConnections(): number {
    return this.connections.size
  }

  // 建表并返回操作入口。表已存在就直接用，所以插件每次启动都可以放心调用。
  defineTable<Row extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    schema: string,
  ): TableHandle<Row> {
    if (!TABLE_NAME.test(name)) {
      throw new Error(`表名只能使用小写字母、数字和下划线，且以字母开头：${name}`)
    }

    const entry = this.connectionForCurrentOwner()
    entry.db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (${schema})`)
    entry.tables.add(name)

    return this.createHandle<Row>(entry, name)
  }

  // 按插件分开记版本，只做还没做过的步骤。
  // 每步连同版本号的更新放进同一个事务，中途失败不会留下做了一半的结构。
  migrate(owner: string, steps: SchemaStep[]): MigrationResult {
    if (!TABLE_NAME.test(owner)) {
      throw new Error(`升级的插件名只能使用小写字母、数字和下划线，且以字母开头：${owner}`)
    }
    const { db } = this.connectionForCurrentOwner()
    const row = db.prepare('SELECT version FROM "_schema_versions" WHERE owner = ?').get(owner) as
      | { version: number }
      | undefined
    const from = row ? Number(row.version) : 0
    if (from > steps.length) {
      throw new Error(`数据库里 ${owner} 的表结构版本是 ${from}，比代码里的 ${steps.length} 新，请用新版本的程序打开`)
    }
    const editor: SchemaEditor = {
      exec: (sql) => db.exec(sql),
      tableExists: (table) => tableExists(db, table),
      hasColumn: (table, column) => hasColumn(db, table, column),
      dropTable: (table) => {
        if (!TABLE_NAME.test(table)) throw new Error(`表名不合法：${table}`)
        db.exec(`DROP TABLE IF EXISTS "${table}"`)
      },
    }
    for (let index = from; index < steps.length; index++) {
      db.exec('BEGIN IMMEDIATE')
      try {
        steps[index]!(editor)
        db.prepare(
          'INSERT INTO "_schema_versions" (owner, version) VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET version = excluded.version',
        ).run(owner, index + 1)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    return { from, to: steps.length }
  }

  // 关键点：这里的 this.ctx 是调用方插件的上下文，不是数据库插件自己的。
  // 所以连接挂在调用方名下，调用方被关闭时连接自动关。
  private connectionForCurrentOwner(): OwnerConnection {
    const fiber = this.ctx.fiber
    const existing = this.connections.get(fiber)
    if (existing) return existing

    const db = new DatabaseSync(this.file, { timeout: 5000 })
    db.exec('PRAGMA foreign_keys = ON')
    const entry: OwnerConnection = { db, tables: new Set(), closed: false, depth: 0 }
    this.connections.set(fiber, entry)
    // 登记在调用方名下的收尾动作。
    this.ctx.effect(() => () => {
      this.connections.delete(fiber)
      this.closeConnection(entry)
    }, 'database.plugin-connection')
    return entry
  }

  // 同一条连接可能被关两次（调用方关闭、数据库插件关闭），所以要防重复。
  private closeConnection(entry: OwnerConnection): void {
    if (entry.closed) return
    entry.closed = true
    entry.db.close()
  }

  // 值一律用占位符传入。只有表名、列名是拼接的，而它们已经校验过。
  private createHandle<Row extends Record<string, unknown>>(
    entry: OwnerConnection,
    name: string,
  ): TableHandle<Row> {
    const db = entry.db
    const handle: TableHandle<Row> = {
      name,
      insert(values) {
        const keys = Object.keys(values)
        if (!keys.length) throw new Error('插入数据不能为空')
        for (const key of keys) {
          if (!COLUMN_NAME.test(key)) throw new Error(`列名不合法：${key}`)
        }
        const columns = keys.map((key) => `"${key}"`).join(', ')
        const placeholders = keys.map(() => '?').join(', ')
        const statement = db.prepare(`INSERT INTO "${name}" (${columns}) VALUES (${placeholders})`)
        const result = statement.run(...keys.map((key) => values[key] as SqlValue))
        const id = Number(result.lastInsertRowid)
        const row = db.prepare(`SELECT * FROM "${name}" WHERE id = ?`).get(id)
        return plain(row) as Row
      },
      get(id) {
        return plain(db.prepare(`SELECT * FROM "${name}" WHERE id = ?`).get(id)) as Row | undefined
      },
      list(options: TableListOptions) {
        const orderBy = options.orderBy ?? 'id'
        if (!COLUMN_NAME.test(orderBy)) throw new Error(`排序列不合法：${orderBy}`)
        const direction = options.direction === 'desc' ? 'DESC' : 'ASC'
        const rows = db
          .prepare(
            `SELECT * FROM "${name}" ORDER BY "${orderBy}" ${direction} LIMIT ? OFFSET ?`,
          )
          .all(options.limit, options.offset)
        return rows.map((row) => plain(row) as Row)
      },
      count() {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as {
          count: number
        }
        return Number(row.count)
      },
      delete(id) {
        const result = db.prepare(`DELETE FROM "${name}" WHERE id = ?`).run(id)
        return Number(result.changes) > 0
      },
      update(id, values) {
        const keys = Object.keys(values)
        if (!keys.length) throw new Error('更新数据不能为空')
        for (const key of keys) {
          if (!COLUMN_NAME.test(key)) throw new Error(`列名不合法：${key}`)
        }
        const assignments = keys.map((key) => `"${key}" = ?`).join(', ')
        const result = db
          .prepare(`UPDATE "${name}" SET ${assignments} WHERE id = ?`)
          .run(...keys.map((key) => values[key] as SqlValue), id)
        if (Number(result.changes) === 0) return undefined
        return plain(db.prepare(`SELECT * FROM "${name}" WHERE id = ?`).get(id)) as Row
      },
      find(where, options: TableFindOptions = {}) {
        const { sql, params } = whereClause(where)
        const orderBy = options.orderBy ?? 'id'
        if (!COLUMN_NAME.test(orderBy)) throw new Error(`排序列不合法：${orderBy}`)
        const direction = options.direction === 'desc' ? 'DESC' : 'ASC'
        return db
          .prepare(`SELECT * FROM "${name}" WHERE ${sql} ORDER BY "${orderBy}" ${direction}`)
          .all(...params)
          .map((row) => plain(row) as Row)
      },
      deleteWhere(where) {
        const { sql, params } = whereClause(where)
        return Number(db.prepare(`DELETE FROM "${name}" WHERE ${sql}`).run(...params).changes)
      },
      transaction(fn) {
        // 最外层用真正的事务，嵌套的用保存点，内层失败时只撤销内层，错误继续往外抛使外层也撤销。
        const outermost = entry.depth === 0
        const point = `sp_${entry.depth}`
        db.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${point}`)
        entry.depth += 1
        try {
          const result = fn()
          entry.depth -= 1
          db.exec(outermost ? 'COMMIT' : `RELEASE ${point}`)
          return result
        } catch (error) {
          entry.depth -= 1
          db.exec(outermost ? 'ROLLBACK' : `ROLLBACK TO ${point}; RELEASE ${point}`)
          throw error
        }
      },
    }
    return handle
  }
}

// 插件入口。创建服务即登记，其他插件声明依赖 database 后就能用。
export const plugin = {
  name: 'database',
  apply(ctx: Context, config: DatabasePluginConfig) {
    new SqliteDatabaseService(ctx, config.file)
  },
}
