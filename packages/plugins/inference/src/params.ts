// 推理参数扩展点：调参插件登记的参数，发起时的校验，合成前交给各调参插件填进合成参数。
// 不认识 Cordis 和 HTTP，插件和接口只是它的外壳，所以能单独测。
import {
  ErrorCodes,
  type GsvSynthesisOptions,
  type InferenceParam,
  type InferenceParamProvider,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'

interface Entry {
  provider: InferenceParamProvider
  /** 登记它的插件。登记发生在插件启动途中，那时还认不出是谁，所以用到时再问。 */
  owner: () => string | null
}

export class ParamRegistry {
  private readonly entries: Entry[] = []

  /** 登记一个参数，返回撤销的办法。同名的已经在了就拒绝。 */
  add(provider: InferenceParamProvider, owner: () => string | null): () => void {
    if (this.find(provider.name)) throw new Error(`推理参数重名：${provider.name}`)
    const entry: Entry = { provider, owner }
    this.entries.push(entry)
    return () => {
      const index = this.entries.indexOf(entry)
      if (index >= 0) this.entries.splice(index, 1)
    }
  }

  list(): InferenceParam[] {
    return this.entries.map(({ provider, owner }) => ({
      name: provider.name,
      title: provider.title,
      description: provider.description,
      type: 'number',
      min: provider.min,
      max: provider.max,
      step: provider.step,
      default: provider.default,
      plugin: owner(),
    }))
  }

  /**
   * 校验发起时的 params：格式不对 400；有没登记的参数 422 unknown_parameter；超出范围 422 invalid_parameter。
   * 返回原样的参数，不补默认值：记录里只存用户传了的。
   */
  validate(raw: unknown): Record<string, number> {
    if (raw === undefined || raw === null) return {}
    if (typeof raw !== 'object' || Array.isArray(raw)) throw AppError.badRequest('params 必须是对象')
    const params = raw as Record<string, unknown>
    const unknown = Object.keys(params).filter((name) => !this.find(name))
    if (unknown.length) {
      throw new AppError(422, ErrorCodes.unknownParameter, `没有这些参数，或提供它们的插件没有启用：${unknown.join('、')}`, {
        unknown,
        available: this.entries.map((entry) => entry.provider.name),
      })
    }
    const result: Record<string, number> = {}
    for (const [name, value] of Object.entries(params)) {
      const { provider } = this.find(name)!
      if (typeof value !== 'number' || !Number.isFinite(value)) throw AppError.badRequest(`参数 ${name} 必须是数`)
      if (value < provider.min || value > provider.max) {
        throw new AppError(
          422,
          ErrorCodes.invalidParameter,
          `${provider.title}需在 ${provider.min} 到 ${provider.max} 之间，当前为 ${value}`,
          { name, value, min: provider.min, max: provider.max },
        )
      }
      result[name] = value
    }
    return result
  }

  /**
   * 合成前按登记先后把参数交给每个调参插件，各自填进合成参数；没传的用默认值。
   * 记录里有、但插件已经关掉的参数直接忽略，由 GSV 取默认值。
   */
  apply(params: Record<string, number>): GsvSynthesisOptions {
    const options: GsvSynthesisOptions = {}
    for (const { provider } of [...this.entries]) {
      provider.apply({ value: params[provider.name] ?? provider.default, options })
    }
    return options
  }

  private find(name: string): Entry | undefined {
    return this.entries.find((entry) => entry.provider.name === name)
  }
}
