// 清洗步骤扩展点：清洗步骤插件往这里登记步骤，流水线按各步声明的顺序排列。
// 撤销由调用方的上下文负责（见 server.ts），这里只管增删和排序。
import type { PreprocessStep, PreprocessStepProvider } from '@cyrano/shared'

interface Entry {
  provider: PreprocessStepProvider
  owner: () => string | null
}

export class StepRegistry {
  private readonly entries: Entry[] = []

  /** 登记一个步骤，返回撤销的办法。编号重复抛错。 */
  add(provider: PreprocessStepProvider, owner: () => string | null): () => void {
    if (!/^[a-z][a-z0-9-]*$/.test(provider.id)) throw new Error(`清洗步骤的编号只能是小写字母、数字和连字符：${provider.id}`)
    if (this.entries.some((entry) => entry.provider.id === provider.id)) {
      throw new Error(`清洗步骤 ${provider.id} 已经登记过`)
    }
    const entry: Entry = { provider, owner }
    this.entries.push(entry)
    return () => {
      const index = this.entries.indexOf(entry)
      if (index >= 0) this.entries.splice(index, 1)
    }
  }

  get(id: string): PreprocessStepProvider | undefined {
    return this.entries.find((entry) => entry.provider.id === id)?.provider
  }

  /** 按流水线顺序：先看声明的顺序，相同再按编号。 */
  list(): PreprocessStep[] {
    return [...this.entries]
      .sort((a, b) => a.provider.order - b.provider.order || a.provider.id.localeCompare(b.provider.id))
      .map(({ provider, owner }) => ({
        id: provider.id,
        title: provider.title,
        description: provider.description,
        order: provider.order,
        skippable: provider.skippable,
        plugin: owner(),
      }))
  }
}
