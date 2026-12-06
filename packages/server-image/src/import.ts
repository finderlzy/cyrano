// 把旧 data 目录导入用户数据命名卷。
//
// 用户数据放在命名卷里（不绑定宿主目录），导入就是借一个临时容器把旧目录的内容复制进卷。
// 做法保守：旧目录只读挂进去，不改它；卷里已经有东西默认拒绝，免得覆盖；
// 复制后把属主换成服务器容器的用户，再用普通用户把数据库打开校验一遍。
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'

export const DEFAULT_VOLUME = 'cyrano-data'
export const DEFAULT_IMAGE = 'cyrano-server:latest'
/** 编排文件的项目名。 */
export const COMPOSE_PROJECT = 'cyrano'
/** 元数据库的文件名，由数据库插件决定，见宿主的 builtins。 */
export const DATABASE_FILE = 'cyrano.sqlite'

export interface DockerResult {
  code: number
  stdout: string
  stderr: string
}
export type DockerRunner = (args: string[]) => Promise<DockerResult>

/** 真的调用 docker。 */
export const runDocker: DockerRunner = (args) =>
  new Promise((resolveResult) => {
    execFile('docker', args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolveResult({ code, stdout, stderr: error && code === 1 && !stderr ? String(error.message) : stderr })
    })
  })

export interface OldDataReport {
  problems: string[]
  warnings: string[]
}

/** 看旧目录像不像 Cyrano 的 data 目录。 */
export function inspectOldData(dir: string): OldDataReport {
  const report: OldDataReport = { problems: [], warnings: [] }
  if (!existsSync(dir)) {
    report.problems.push(`旧 data 目录不存在：${dir}`)
    return report
  }
  if (!statSync(dir).isDirectory()) {
    report.problems.push(`旧 data 路径不是目录：${dir}`)
    return report
  }
  if (!existsSync(join(dir, DATABASE_FILE))) {
    report.problems.push(`旧目录里没有 ${DATABASE_FILE}，不像 Cyrano 的 data 目录：${dir}`)
  }
  if (existsSync(join(dir, `${DATABASE_FILE}-wal`))) {
    report.warnings.push('旧目录里有没合并的写入日志（-wal），旧服务可能还开着；请先停掉旧服务再导入，以免复制到一半的数据')
  }
  return report
}

export interface ImportOptions {
  /** 旧 data 目录。 */
  oldDir: string
  volume?: string
  /** 借来复制的镜像，要有 sh、cp、chown 和 node；默认就是服务器容器的镜像。 */
  image?: string
  /** 卷里已经有内容时仍然导入（合并，同名文件被覆盖）。 */
  force?: boolean
  docker?: DockerRunner
  log?: (message: string) => void
}

export interface ImportResult {
  volume: string
  integrity: string
  /** 数据库里的表数。 */
  tables: number
  warnings: string[]
}

// 在卷里用普通用户打开数据库：WAL 里没合并的写入由这一步合并，同时检查数据库有没有坏。
const VERIFY_SCRIPT = `
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync('/data/${DATABASE_FILE}')
const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check
const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get().n
db.close()
console.log(JSON.stringify({ integrity, tables }))
`

export async function importData(options: ImportOptions): Promise<ImportResult> {
  const volume = options.volume ?? DEFAULT_VOLUME
  const image = options.image ?? DEFAULT_IMAGE
  const docker = options.docker ?? runDocker
  const log = options.log ?? (() => undefined)
  const oldDir = resolve(options.oldDir)

  const report = inspectOldData(oldDir)
  if (report.problems.length) throw new Error(report.problems.join('；'))
  for (const warning of report.warnings) log(`注意：${warning}`)

  const mountVolume = `${volume}:/data`
  const base = ['run', '--rm', '-v', mountVolume]

  // 零、按编排文件的口径建卷：带上 compose 的标签，之后 docker compose up 就认它是自己的卷，不会提示“卷不是 compose 建的”。
  // 卷已经存在时 docker 什么都不改。
  const created = await docker([
    'volume',
    'create',
    '--label',
    `com.docker.compose.project=${COMPOSE_PROJECT}`,
    '--label',
    `com.docker.compose.volume=${volume}`,
    volume,
  ])
  if (created.code !== 0) throw new Error(`建卷 ${volume} 失败：${created.stderr.trim()}`)

  // 一、卷是不是空的。
  const probe = await docker([...base, '--user', 'root', image, 'sh', '-c', 'ls -A /data | wc -l'])
  if (probe.code !== 0) throw new Error(`没法查看卷 ${volume}：${probe.stderr.trim()}`)
  const existing = Number(probe.stdout.trim())
  if (existing > 0 && !options.force) {
    throw new Error(`卷 ${volume} 不是空的（有 ${existing} 项），导入会覆盖同名文件；确认要合并请加 --force`)
  }

  // 二、复制并换属主。旧目录只读。
  log(`复制 ${oldDir} 到卷 ${volume} …`)
  const copy = await docker([
    ...base,
    '-v',
    `${oldDir}:/old:ro`,
    '--user',
    'root',
    image,
    'sh',
    '-c',
    'cp -a /old/. /data/ && chown -R 1000:1000 /data',
  ])
  if (copy.code !== 0) throw new Error(`复制失败：${copy.stderr.trim()}`)

  // 三、用服务器容器的身份打开数据库。
  const verify = await docker([...base, '--user', 'node', image, 'node', '-e', VERIFY_SCRIPT])
  if (verify.code !== 0) throw new Error(`数据库校验没通过（卷里已经有复制的内容）：${verify.stderr.trim()}`)
  const found = JSON.parse(verify.stdout.trim().split('\n').pop()!) as { integrity: string; tables: number }
  if (found.integrity !== 'ok') throw new Error(`数据库校验没通过（卷里已经有复制的内容）：${found.integrity}`)
  log(`导入完成：数据库完整，${found.tables} 张表`)
  return { volume, integrity: found.integrity, tables: found.tables, warnings: report.warnings }
}
