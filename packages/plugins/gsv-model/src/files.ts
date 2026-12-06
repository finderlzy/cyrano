// 角色目录下的文件操作：存进来、挪进回收目录、再挪回来。
// 删除不是直接删：先挪进回收目录，整件事确认后才真删，失败了还能挪回去。
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { TransferMode } from '@cyrano/shared'

/** 把文件放到目标位置。move 先试改名，跨磁盘时退回复制再删。 */
export async function place(source: string, target: string, transfer: TransferMode): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  if (transfer === 'copy') {
    await copyFile(source, target)
    return
  }
  try {
    await rename(source, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await copyFile(source, target)
    await rm(source, { force: true })
  }
}

export interface Trashed {
  /** 真删。 */
  discard(): Promise<void>
  /** 全部挪回原处。 */
  restore(): Promise<void>
}

/** 回收目录和临时目录放在数据目录里，保证与要挪的文件在同一块磁盘上，改名才不会失败。 */
export class Trash {
  constructor(private readonly dir: string) {}

  /** 把文件或目录挪进回收目录。不存在的跳过。 */
  async take(paths: string[]): Promise<Trashed> {
    const batch = join(this.dir, randomUUID())
    const moved: Array<{ from: string; to: string }> = []
    const restore = async () => {
      for (const item of moved.reverse()) {
        await mkdir(dirname(item.from), { recursive: true })
        await rename(item.to, item.from)
      }
      await rm(batch, { recursive: true, force: true })
    }
    try {
      let index = 0
      for (const from of paths) {
        const to = join(batch, String(index++))
        await mkdir(batch, { recursive: true })
        try {
          await rename(from, to)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        moved.push({ from, to })
      }
    } catch (error) {
      await restore().catch(() => undefined)
      throw error
    }
    return {
      discard: () => rm(batch, { recursive: true, force: true }),
      restore,
    }
  }
}
