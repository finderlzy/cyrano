// 基础服务的接口声明。
// 只放接口不放实现：功能插件依赖的是“有这么个服务”，而不是某个具体插件的代码。
import type { Context } from 'cordis'
import type { EnvironmentService } from './environment'
import type { ErrorBody } from './error'
import type { PluginSummary } from './plugin'

export type SqlValue = string | number | bigint | null | Uint8Array

export interface TableListOptions {
  limit: number
  offset: number
  orderBy?: string
  direction?: 'asc' | 'desc'
}

export interface TableFindOptions {
  orderBy?: string
  direction?: 'asc' | 'desc'
}

/** 一张表的操作入口：增删改查，条件只支持“列等于值”，够各插件管自己的数据。 */
export interface TableHandle<Row extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string
  insert(values: Record<string, SqlValue>): Row
  get(id: number): Row | undefined
  list(options: TableListOptions): Row[]
  count(): number
  delete(id: number): boolean
  /** 按编号改部分字段，返回改后的行；编号不存在返回 undefined。 */
  update(id: number, values: Record<string, SqlValue>): Row | undefined
  /** 列全部等于给定值的行，默认按编号升序。 */
  find(where: Record<string, SqlValue>, options?: TableFindOptions): Row[]
  /** 删除列全部等于给定值的行，返回删了几行；条件不能为空，免得误删整张表。 */
  deleteWhere(where: Record<string, SqlValue>): number
  /**
   * 在一个事务里执行：正常返回就提交，抛错就整体撤销并把错误原样抛出。
   * 事务覆盖本插件的所有表（同一条连接）。fn 必须是同步的。可以嵌套，内层失败则外层一并撤销。
   */
  transaction<T>(fn: () => T): T
}

/** 表结构升级的一步里能做的事：执行语句，以及看看现在的表长什么样。 */
export interface SchemaEditor {
  exec(sql: string): void
  tableExists(table: string): boolean
  hasColumn(table: string, column: string): boolean
  /** 删表；表不存在不报错。 */
  dropTable(table: string): void
}

/** 表结构升级的一步。同一个插件的步骤按数组顺序执行，已经做过的不再做，所以只能往后加，不能改已有的。 */
export type SchemaStep = (editor: SchemaEditor) => void

export interface MigrationResult {
  /** 升级前数据库里记的版本，全新的库为 0。 */
  from: number
  /** 升级后的版本，等于步骤数。 */
  to: number
}

export interface DatabaseService {
  /** 当前由插件作用域持有的数据库连接数。 */
  readonly openConnections: number
  /**
   * 升级调用方插件的表结构。owner 是插件名，数据库里按它分别记版本，每个插件互不影响。
   * 只做还没做过的步骤；每步和版本号的更新在同一个事务里，某步抛错就停下、这步撤销、错误原样抛出。
   * 数据库里记的版本比步骤还多（数据库比代码新）也抛错。
   * 要在 defineTable 之前调用：步骤可以先清掉或改好旧结构的同名表，再由 defineTable 建新的；
   * 步骤也要能在全新的库上执行（表不存在就什么也不用做）。
   */
  migrate(owner: string, steps: SchemaStep[]): MigrationResult
  defineTable<Row extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    schema: string,
  ): TableHandle<Row>
}

/** 宿主提供的插件开关能力。插件管理插件靠它工作。 */
export interface PluginHostService {
  list(): PluginSummary[]
  dependents(name: string): string[]
  isEnabled(name: string): boolean
  setEnabled(name: string, enabled: boolean): Promise<PluginSummary>
  /** 这个上下文属于哪个正在运行的插件；不属于任何插件时为 null。 */
  pluginOf(ctx: Context): string | null
}

/** 一个请求的基本信息。门禁只看方法和路径，不读请求体。 */
export interface GateRequest {
  method: string
  path: string
}

/**
 * 请求门禁：返回错误就拦下，返回 null 放行。
 * 多个门禁按登记顺序执行，第一个拦下的生效。
 */
export type GateGuard = (request: GateRequest) => ErrorBody | null | Promise<ErrorBody | null>

/**
 * 宿主提供的全局请求门禁。
 * 插件在这里登记规则，宿主统一在所有接口之前执行，插件自己不用每个接口写一遍。
 * 登记挂在调用方名下，插件关闭时规则自动撤销。
 */
export interface RequestGateService {
  register(guard: GateGuard): void
  /** 登记豁免：匹配的请求不经过任何门禁。登记同样挂在调用方名下，随插件关闭撤销。 */
  exempt(match: (request: GateRequest) => boolean): void
  check(request: GateRequest): Promise<ErrorBody | null>
}

// 把服务挂到上下文的类型上，插件里才能直接写 ctx.database。
declare module 'cordis' {
  interface Context {
    database: DatabaseService
    pluginHost: PluginHostService
    environment: EnvironmentService
    requestGate: RequestGateService
  }
}
