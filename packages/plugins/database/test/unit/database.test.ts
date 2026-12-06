import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { plugin as databasePlugin } from '@cyrano/plugin-database'
import type { MigrationResult, SchemaStep, TableHandle } from '@cyrano/shared'

const cleanups: Array<() => Promise<void>> = []

async function makeContext() {
  const dir = await mkdtemp(join(tmpdir(), 'cyrano-db-'))
  const file = join(dir, 'test.sqlite')
  const ctx = new Context()
  const dbFiber = await ctx.plugin(databasePlugin, { file })
  cleanups.push(async () => {
    await dbFiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  return { ctx, file, dbFiber }
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

interface Note extends Record<string, unknown> {
  id: number
  text: string
  createdAt: string
}

const notesSchema =
  'id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL'

function noteConsumer(ctx: Context) {
  const table = ctx.database.defineTable<Note>('notes', notesSchema)
  table.insert({ text: '第一条', created_at: '2026-01-01T00:00:00+08:00' })
  table.insert({ text: '第二条', created_at: '2026-01-02T00:00:00+08:00' })
}
noteConsumer.inject = ['database']

describe('database 插件', () => {
  it('插件可以建表并读写自己的数据', async () => {
    const { ctx } = await makeContext()
    const fiber = ctx.plugin(noteConsumer)
    await fiber

    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    expect(table.count()).toBe(2)
    expect(table.list({ limit: 1, offset: 1, orderBy: 'id', direction: 'desc' })).toMatchObject([
      { text: '第一条' },
    ])
    expect(table.get(1)).toMatchObject({ text: '第一条' })
  })

  it('关闭插件后连接关闭，数据保留', async () => {
    const { ctx } = await makeContext()
    const fiber = ctx.plugin(noteConsumer)
    await fiber
    expect(ctx.database.openConnections).toBe(1)

    await fiber.dispose()
    expect(ctx.database.openConnections).toBe(0)

    const again = ctx.plugin(noteConsumer)
    await again
    expect(ctx.database.openConnections).toBe(1)
    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    expect(table.count()).toBe(4)
  })

  it('连接按插件隔离，关闭一个不影响另一个', async () => {
    const { ctx } = await makeContext()
    const a = ctx.plugin(noteConsumer)
    await a
    const b = ctx.plugin(noteConsumer)
    await b
    expect(ctx.database.openConnections).toBe(2)

    await a.dispose()
    expect(ctx.database.openConnections).toBe(1)

    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    expect(table.count()).toBe(4)
  })

  it('关闭数据库插件时一并关闭各插件的连接', async () => {
    const { ctx, dbFiber } = await makeContext()
    const fiber = ctx.plugin(noteConsumer)
    await fiber
    const database = ctx.database
    expect(database.openConnections).toBe(1)

    await dbFiber.dispose()
    expect(database.openConnections).toBe(0)
    expect(ctx.database).toBeUndefined()
    await expect(fiber.dispose()).resolves.toBeUndefined()
  })

  it('关闭数据库插件后服务消失，重新开启后数据仍在', async () => {
    const { ctx, file } = await makeContext()
    const fiber = ctx.plugin(noteConsumer)
    await fiber
    await fiber.dispose()

    const ctx2 = new Context()
    const dbFiber = await ctx2.plugin(databasePlugin, { file })
    cleanups.push(async () => {
      await dbFiber.dispose()
    })
    const table: TableHandle<Note> = ctx2.database.defineTable<Note>('notes', notesSchema)
    expect(table.count()).toBe(2)
  })

  it('拒绝不合法的表名', async () => {
    const { ctx } = await makeContext()
    expect(() => ctx.database.defineTable('bad-name; drop table x', 'id INTEGER')).toThrowError(
      /表名/,
    )
  })
  it('按编号更新部分字段，其余字段不变；编号不存在返回 undefined', async () => {
    const { ctx } = await makeContext()
    await ctx.plugin(noteConsumer)
    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    expect(table.update(1, { text: '改过了' })).toMatchObject({ id: 1, text: '改过了', created_at: '2026-01-01T00:00:00+08:00' })
    expect(table.get(1)).toMatchObject({ text: '改过了' })
    expect(table.update(99, { text: 'x' })).toBeUndefined()
    expect(() => table.update(1, { 'text; drop': 'x' })).toThrowError(/列名/)
  })

  it('按条件查找和删除，条件值走占位符', async () => {
    const { ctx } = await makeContext()
    await ctx.plugin(noteConsumer)
    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    table.insert({ text: '第一条', created_at: '2026-01-03T00:00:00+08:00' })
    expect(table.find({ text: '第一条' }).map((row) => row.id)).toEqual([1, 3])
    expect(table.find({ text: '第一条' }, { orderBy: 'id', direction: 'desc' }).map((row) => row.id)).toEqual([3, 1])
    expect(table.find({ text: "x' OR '1'='1" })).toEqual([])
    expect(table.find({ text: '第一条', created_at: '2026-01-03T00:00:00+08:00' }).map((row) => row.id)).toEqual([3])
    expect(table.deleteWhere({ text: '第一条' })).toBe(2)
    expect(table.count()).toBe(1)
    expect(() => table.deleteWhere({})).toThrowError(/条件/)
  })

  it('事务：全部成功才生效，中途抛错则整体撤销并把错误抛出', async () => {
    const { ctx } = await makeContext()
    await ctx.plugin(noteConsumer)
    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    const result = table.transaction(() => {
      table.insert({ text: '甲', created_at: 'x' })
      table.insert({ text: '乙', created_at: 'x' })
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(table.count()).toBe(4)

    expect(() =>
      table.transaction(() => {
        table.deleteWhere({ created_at: 'x' })
        table.insert({ text: '丙', created_at: 'x' })
        throw new Error('中途失败')
      }),
    ).toThrowError('中途失败')
    expect(table.count()).toBe(4)
    expect(table.find({ text: '丙' })).toEqual([])
  })

  it('事务可以嵌套，内层失败时外层一并撤销', async () => {
    const { ctx } = await makeContext()
    await ctx.plugin(noteConsumer)
    const table = ctx.database.defineTable<Note>('notes', notesSchema)
    expect(() =>
      table.transaction(() => {
        table.insert({ text: '外层', created_at: 'x' })
        table.transaction(() => {
          throw new Error('内层失败')
        })
      }),
    ).toThrowError('内层失败')
    expect(table.count()).toBe(2)
  })

})

describe('表结构升级', () => {
  // 每个测试用一个“只做升级”的小插件，名字不同，版本分开记。
  function upgrader(owner: string, steps: SchemaStep[], seen: { result?: MigrationResult } = {}) {
    const plugin = (ctx: Context) => {
      seen.result = ctx.database.migrate(owner, steps)
    }
    plugin.inject = ['database']
    return plugin
  }

  it('全新的库：按顺序做完全部步骤，记下版本', async () => {
    const { ctx } = await makeContext()
    const order: number[] = []
    const seen: { result?: MigrationResult } = {}
    await ctx.plugin(
      upgrader('alpha', [() => void order.push(1), () => void order.push(2)], seen),
    )
    expect(order).toEqual([1, 2])
    expect(seen.result).toEqual({ from: 0, to: 2 })
  })

  it('再次启动只做还没做过的步骤', async () => {
    const { ctx } = await makeContext()
    const calls: string[] = []
    const first = ctx.plugin(upgrader('alpha', [() => void calls.push('一')]))
    await first
    await first.dispose()
    const seen: { result?: MigrationResult } = {}
    await ctx.plugin(upgrader('alpha', [() => void calls.push('一'), () => void calls.push('二')], seen))
    expect(calls).toEqual(['一', '二'])
    expect(seen.result).toEqual({ from: 1, to: 2 })
  })

  it('各插件分开记版本，互不影响', async () => {
    const { ctx } = await makeContext()
    const calls: string[] = []
    await ctx.plugin(upgrader('alpha', [() => void calls.push('a1')]))
    await ctx.plugin(upgrader('beta', [() => void calls.push('b1'), () => void calls.push('b2')]))
    expect(calls).toEqual(['a1', 'b1', 'b2'])
  })

  it('步骤能改旧结构：看表有没有、有没有某一列，再清掉，之后建新结构的表', async () => {
    const { ctx } = await makeContext()
    // 旧版本的插件建过一张旧结构的表，里面有数据。
    const legacy = (inner: Context) => {
      const table = inner.database.defineTable('legacy_items', 'id INTEGER PRIMARY KEY AUTOINCREMENT, speaker_id INTEGER NOT NULL')
      table.insert({ speaker_id: 1 })
    }
    legacy.inject = ['database']
    const old = ctx.plugin(legacy)
    await old
    await old.dispose()

    const seen: Record<string, boolean> = {}
    const upgraded = (inner: Context) => {
      inner.database.migrate('legacy', [
        (editor) => {
          seen.existed = editor.tableExists('legacy_items')
          seen.oldColumn = editor.hasColumn('legacy_items', 'speaker_id')
          if (seen.oldColumn) editor.dropTable('legacy_items')
        },
      ])
      const table = inner.database.defineTable('legacy_items', 'id INTEGER PRIMARY KEY AUTOINCREMENT, character_id INTEGER NOT NULL')
      seen.empty = table.count() === 0
      seen.newColumn = inner.database.migrate('other', []).to === 0
      table.insert({ character_id: 2 })
    }
    upgraded.inject = ['database']
    await ctx.plugin(upgraded)
    expect(seen).toEqual({ existed: true, oldColumn: true, empty: true, newColumn: true })
  })

  it('全新的库上，同样的步骤什么也不用做（表不存在）', async () => {
    const { ctx } = await makeContext()
    const seen: Record<string, boolean> = {}
    await ctx.plugin(
      upgrader('legacy', [
        (editor) => {
          seen.existed = editor.tableExists('legacy_items')
          editor.dropTable('legacy_items')
        },
      ]),
    )
    expect(seen.existed).toBe(false)
  })

  it('某一步抛错：这一步整体撤销，版本不前进，错误原样抛出；修好后从这一步接着做', async () => {
    const { ctx } = await makeContext()
    const bad = ctx.plugin(
      upgrader('alpha', [
        (editor) => editor.exec('CREATE TABLE "step_one" (id INTEGER)'),
        (editor) => {
          editor.exec('CREATE TABLE "step_two" (id INTEGER)')
          throw new Error('第二步坏了')
        },
      ]),
    )
    await expect(bad).rejects.toThrowError('第二步坏了')

    const seen: { result?: MigrationResult; two?: boolean } = {}
    await ctx.plugin(
      upgrader(
        'alpha',
        [
          () => {
            throw new Error('第一步已经做过，不该再做')
          },
          (editor) => {
            seen.two = editor.tableExists('step_two')
            editor.exec('CREATE TABLE "step_two" (id INTEGER)')
          },
        ],
        seen,
      ),
    )
    expect(seen.result).toEqual({ from: 1, to: 2 })
    expect(seen.two).toBe(false)
  })

  it('数据库比代码新（记的版本比步骤多）：拒绝', async () => {
    const { ctx } = await makeContext()
    const first = ctx.plugin(upgrader('alpha', [() => undefined, () => undefined]))
    await first
    await first.dispose()
    await expect(ctx.plugin(upgrader('alpha', [() => undefined]))).rejects.toThrowError(/比代码里的/)
  })

  it('插件名不合法：拒绝', async () => {
    const { ctx } = await makeContext()
    await expect(ctx.plugin(upgrader('bad name;', []))).rejects.toThrowError(/插件名/)
  })
})

