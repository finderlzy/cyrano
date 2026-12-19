// 推理页的前端逻辑：默认选中、显示文字、要发给后端的参数，以及参数面板的控件登记处。
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import type { InferenceParam } from '@cyrano/shared'
import { ParamControlsService } from '../../src/client/controls'
import {
  defaultSelection,
  formatParamValue,
  referenceLabel,
  requestParams,
  trialModelChoice,
  trialSentence,
} from '../../src/client/view'

const speed: InferenceParam = {
  name: 'speed',
  title: '语速',
  description: '',
  type: 'number',
  min: 0.6,
  max: 1.65,
  step: 0.05,
  default: 1,
  plugin: 'speed',
}

describe('默认选中', () => {
  const items = [{ id: 3 }, { id: 5 }, { id: 8 }]
  it('沿用上次的选择', () => {
    expect(defaultSelection(items, 5)).toBe(5)
  })
  it('上次的已经不在了，或没有上次，选第一个', () => {
    expect(defaultSelection(items, 4)).toBe(3)
    expect(defaultSelection(items, null)).toBe(3)
  })
  it('一个都没有就不选', () => {
    expect(defaultSelection([], 5)).toBeNull()
  })
})

describe('显示文字', () => {
  it('参数值按步长的精度显示', () => {
    expect(formatParamValue(1, 0.05)).toBe('1.00')
    expect(formatParamValue(1.25, 0.05)).toBe('1.25')
    expect(formatParamValue(3, 1)).toBe('3')
    expect(formatParamValue(0.3000000004, 0.1)).toBe('0.3')
  })
})

describe('要发给后端的参数', () => {
  it('只发改过的、且后端还列着的参数；没改的由后端取默认值', () => {
    expect(requestParams({ speed: 1.2 }, [speed])).toEqual({ speed: 1.2 })
    expect(requestParams({ speed: 1 }, [speed])).toEqual({})
    expect(requestParams({ speed: 1.2, pitch: 2 }, [speed])).toEqual({ speed: 1.2 })
    expect(requestParams({ speed: 1.2 }, [])).toEqual({})
  })
})

describe('参数面板的控件登记处', () => {
  it('调参插件放进来的控件能取到，插件卸载后自动撤下并通知', async () => {
    const root = new Context()
    await root.plugin(ParamControlsService)
    const service = root.inferenceParamControls
    let changes = 0
    service.subscribe(() => changes++)
    const Control = () => null
    const fiber = root.plugin({
      name: 'speed-client',
      inject: ['inferenceParamControls'],
      apply(ctx: Context) {
        ctx.inferenceParamControls.add('speed', Control)
      },
    })
    await fiber
    expect(service.get('speed')).toBe(Control)
    expect(changes).toBe(1)
    await fiber.dispose()
    expect(service.get('speed')).toBeUndefined()
    expect(changes).toBe(2)
  })
})

describe('试听用哪个模型', () => {
  const models = [{ id: 3, isDefault: false }, { id: 5, isDefault: true }, { id: 8, isDefault: false }]

  it('点了某一行的“试听”：用那个模型', () => {
    expect(trialModelChoice(models, 8, 3)).toBe(8)
  })

  it('没点：先用默认模型，没有默认就沿用上次的，再没有选第一个', () => {
    expect(trialModelChoice(models, null, 3)).toBe(5)
    expect(trialModelChoice(models.map((m) => ({ ...m, isDefault: false })), null, 8)).toBe(8)
    expect(trialModelChoice(models.map((m) => ({ ...m, isDefault: false })), null, null)).toBe(3)
    expect(trialModelChoice([], null, null)).toBeNull()
  })

  it('点的那一行已经不在了：按没点算', () => {
    expect(trialModelChoice(models, 99, null)).toBe(5)
  })
})

describe('试听的例句', () => {
  it('按角色的素材语言给一句', () => {
    expect(trialSentence('zh')).toBe('今天天气真好。')
    expect(trialSentence('ja')).toBe('今日はいい天気ですね。')
  })
})

describe('参考音频的显示名', () => {
  it('有备注用备注，没有备注按顺序叫“参考 N”', () => {
    expect(referenceLabel({ note: '平静' }, 0)).toBe('平静')
    expect(referenceLabel({ note: '  ' }, 0)).toBe('参考 1')
    expect(referenceLabel({ note: '' }, 2)).toBe('参考 3')
  })
})
