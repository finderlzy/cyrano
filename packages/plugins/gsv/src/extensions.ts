// 推理服务的扩展登记：别的插件补充的启动文件、环境变量和请求参数，合并成推理服务实际用的那一份。
// 不认识 Cordis 和计算端，插件和管理器只是它的外壳，所以能单独测。
//
// 合并规则（登记时检查，不符的抛错、登记不生效；这样冲突在插件启动时就暴露，不会拖到合成时）：
// 一、文件：键是推理服务目录下的相对路径；不能用 Cyrano 自己写的文件名，不能跳出目录，不能与别的扩展重名。
// 二、环境变量：同名只有 PYTHONPATH 合并，按登记先后拼接并去重；
//     其余同名变量取值相同才算不冲突，不同就拒绝，免得谁覆盖谁取决于登记先后。
// 三、请求参数：与别的扩展同名且取值不同的拒绝；与 Cyrano 自己要传的参数同名时，合成那一侧以 Cyrano 的为准。
import { delimiter } from 'node:path/posix'
import type { GsvExtension } from '@cyrano/shared'

/** 合并后的启动配置：要写进推理服务目录的文件和环境变量。 */
export interface GsvLaunchExtras {
  files: Record<string, string>
  /** 不含 PYTHONPATH；它单独由 pythonPath 给出，因为要和 GSV 环境自带的路径拼起来。 */
  vars: Record<string, string>
  /** 各扩展给的 PYTHONPATH 条目，按登记先后，已去重；没有扩展给就是空数组。 */
  pythonPath: string[]
}

interface Entry {
  extension: GsvExtension
}

// 条目是 ':' 分隔的路径列表，推理服务在 Linux 容器里，分隔符固定。
const PATH_VAR = 'PYTHONPATH'

export class GsvExtensionRegistry {
  private readonly entries: Entry[] = []

  /**
   * @param reserved Cyrano 自己写的文件名，扩展不能占用。
   * @param onChange 登记或撤销之后调用。
   */
  constructor(
    private readonly reserved: readonly string[],
    private readonly onChange: () => void,
  ) {}

  /** 登记一个扩展，返回撤销的办法。登记时复制一份，之后调用方改自己的对象不影响这里。 */
  add(extension: GsvExtension): () => void {
    const copy = snapshot(extension)
    this.check(copy)
    const entry: Entry = { extension: copy }
    this.entries.push(entry)
    this.onChange()
    return () => {
      const index = this.entries.indexOf(entry)
      if (index < 0) return
      this.entries.splice(index, 1)
      this.onChange()
    }
  }

  /** 当前登记着的扩展名，按登记先后。 */
  names(): string[] {
    return this.entries.map((entry) => entry.extension.name)
  }

  /** 合并后的启动配置。 */
  launch(): GsvLaunchExtras {
    const files: Record<string, string> = {}
    const vars: Record<string, string> = {}
    const pythonPath: string[] = []
    for (const { extension } of this.entries) {
      Object.assign(files, extension.files)
      for (const [key, value] of Object.entries(extension.vars ?? {})) {
        if (key === PATH_VAR) {
          for (const item of value.split(delimiter)) if (item && !pythonPath.includes(item)) pythonPath.push(item)
        } else {
          vars[key] = value
        }
      }
    }
    return { files, vars, pythonPath }
  }

  /** 合并后的请求参数。 */
  requestParams(): Record<string, unknown> {
    const params: Record<string, unknown> = {}
    for (const { extension } of this.entries) Object.assign(params, extension.requestParams)
    return params
  }

  private check(extension: GsvExtension): void {
    if (!extension.name) throw new Error('GSV 扩展必须有名字')
    if (this.entries.some((entry) => entry.extension.name === extension.name)) {
      throw new Error(`GSV 扩展重名：${extension.name}`)
    }
    for (const path of Object.keys(extension.files ?? {})) {
      if (!safeRelative(path)) throw new Error(`GSV 扩展 ${extension.name} 的文件名不合法：${path}`)
      if (this.reserved.includes(path)) {
        throw new Error(`GSV 扩展 ${extension.name} 的文件名被 Cyrano 占用：${path}`)
      }
      const other = this.entries.find((entry) => path in (entry.extension.files ?? {}))
      if (other) throw new Error(`GSV 扩展 ${extension.name} 与 ${other.extension.name} 的文件重名：${path}`)
    }
    for (const [key, value] of Object.entries(extension.vars ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`GSV 扩展 ${extension.name} 的环境变量名不合法：${key}`)
      if (key === PATH_VAR) continue
      const other = this.entries.find((entry) => {
        const existing = entry.extension.vars?.[key]
        return existing !== undefined && existing !== value
      })
      if (other) throw new Error(`GSV 扩展 ${extension.name} 与 ${other.extension.name} 的环境变量冲突：${key}`)
    }
    for (const [key, value] of Object.entries(extension.requestParams ?? {})) {
      const other = this.entries.find((entry) => {
        const params = entry.extension.requestParams ?? {}
        return key in params && JSON.stringify(params[key]) !== JSON.stringify(value)
      })
      if (other) throw new Error(`GSV 扩展 ${extension.name} 与 ${other.extension.name} 的请求参数冲突：${key}`)
    }
  }
}

function safeRelative(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false
  return !path.split('/').some((part) => part === '..' || part === '' || part === '.')
}

function snapshot(extension: GsvExtension): GsvExtension {
  return {
    name: extension.name,
    files: { ...extension.files },
    vars: { ...extension.vars },
    requestParams: JSON.parse(JSON.stringify(extension.requestParams ?? {})) as Record<string, unknown>,
  }
}
