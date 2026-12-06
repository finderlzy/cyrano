// 两个扩展点的登记处：台词来源和声音来源。撤销由调用方的上下文负责，这里只管增删和顺序。
import { voiceCategoryLabels, voiceCategoryOfScope } from '@cyrano/shared'
import type {
  LineSourceInfo,
  LineSourceProvider,
  VoiceSourceInfo,
  VoiceSourceProvider,
  VoiceSourceScope,
} from '@cyrano/shared'

interface Entry<T> {
  provider: T
  owner: () => string | null
}

class Registry<T extends { id: string; title: string; description: string }> {
  private readonly entries: Entry<T>[] = []

  /** 登记，返回撤销的办法。编号重复抛错。 */
  add(provider: T, owner: () => string | null): () => void {
    if (!/^[a-z][a-z0-9-]*$/.test(provider.id)) throw new Error(`编号只能是小写字母、数字和连字符：${provider.id}`)
    if (this.entries.some((entry) => entry.provider.id === provider.id)) {
      throw new Error(`编号 ${provider.id} 已经登记过`)
    }
    const entry: Entry<T> = { provider, owner }
    this.entries.push(entry)
    return () => {
      const index = this.entries.indexOf(entry)
      if (index >= 0) this.entries.splice(index, 1)
    }
  }

  get(id: string): T | undefined {
    return this.entries.find((entry) => entry.provider.id === id)?.provider
  }

  /** 没指定来源时用第一个登记的；给了条件就用第一个符合的。 */
  first(match: (provider: T) => boolean = () => true): T | undefined {
    return this.entries.find((entry) => match(entry.provider))?.provider
  }

  list(): Array<{ provider: T; plugin: string | null }> {
    return this.entries.map(({ provider, owner }) => ({ provider, plugin: owner() }))
  }
}

export class LineSourceRegistry {
  private readonly registry = new Registry<LineSourceProvider>()

  add(provider: LineSourceProvider, owner: () => string | null): () => void {
    return this.registry.add(provider, owner)
  }
  get(id: string): LineSourceProvider | undefined {
    return this.registry.get(id)
  }
  /** 没指定来源时用第一个要上传文件的。 */
  first(): LineSourceProvider | undefined {
    return this.registry.first((provider) => (provider.input ?? 'file') === 'file')
  }
  /** 从音轨识别的来源里第一个登记的。 */
  firstAudio(): LineSourceProvider | undefined {
    return this.registry.first((provider) => provider.input === 'audio')
  }
  /** 把文稿拆成句子的来源里第一个登记的。 */
  firstText(): LineSourceProvider | undefined {
    return this.registry.first((provider) => provider.input === 'text')
  }
  list(): LineSourceInfo[] {
    return this.registry.list().map(({ provider, plugin }) => ({
      id: provider.id,
      title: provider.title,
      description: provider.description,
      input: provider.input ?? 'file',
      extensions: [...provider.extensions],
      plugin,
    }))
  }
}

export class VoiceSourceRegistry {
  private readonly registry = new Registry<VoiceSourceProvider>()

  add(provider: VoiceSourceProvider, owner: () => string | null): () => void {
    return this.registry.add(provider, owner)
  }
  get(id: string): VoiceSourceProvider | undefined {
    return this.registry.get(id)
  }
  /** 这一类里第一个登记的：字幕配音默认逐句合成的，变声配音默认整条音轨变声的。 */
  first(scope: VoiceSourceScope = 'line'): VoiceSourceProvider | undefined {
    return this.registry.first((provider) => (provider.scope ?? 'line') === scope)
  }
  /** 一种出声方式默认用的来源：变声是第一个整条音轨变声的，TTS 是第一个逐句合成的。 */
  firstOf(category: 'convert' | 'tts'): VoiceSourceProvider | undefined {
    return this.first(category === 'convert' ? 'track' : 'line')
  }
  /** 所有登记的来源，按登记先后。 */
  all(): VoiceSourceProvider[] {
    return this.registry.list().map(({ provider }) => provider)
  }
  list(): VoiceSourceInfo[] {
    return this.registry.list().map(({ provider, plugin }) => {
      const scope = provider.scope ?? 'line'
      const category = voiceCategoryOfScope(scope)
      return {
        id: provider.id,
        title: provider.title,
        description: provider.description,
        scope,
        category,
        categoryLabel: voiceCategoryLabels[category],
        plugin,
      }
    })
  }
}
