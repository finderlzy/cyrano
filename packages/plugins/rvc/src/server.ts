// RVC 适配插件的后端：把 RvcManager 包成 ctx.rvc 服务，别的插件经它检查、训练、变声，不碰 RVC 细节。
import { Service, type Context } from 'cordis'
import type {
  RvcConversionInput,
  RvcConversionResult,
  RvcModelInfo,
  RvcService,
  RvcTrainingInput,
  RvcTrainingOutput,
} from '@cyrano/shared'
import { RvcManager } from './service'

class RvcServiceImpl extends Service implements RvcService {
  constructor(ctx: Context, private readonly manager: RvcManager) {
    super(ctx, 'rvc')
  }

  inspectModel(file: string): Promise<RvcModelInfo> {
    return this.manager.inspectModel(file)
  }

  train(input: RvcTrainingInput): Promise<RvcTrainingOutput> {
    return this.manager.train(input)
  }

  convert(input: RvcConversionInput): Promise<RvcConversionResult> {
    return this.manager.convert(input)
  }
}

export const plugin = {
  name: 'rvc',
  inject: ['compute'],
  apply(ctx: Context): void {
    const manager = new RvcManager({ compute: () => ctx.compute })
    new RvcServiceImpl(ctx, manager)
  },
}
