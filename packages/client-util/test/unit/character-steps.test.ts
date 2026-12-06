// 角色页四步的状态规则，对着 docs/ui.md 第 3 节：
// 每步四种状态；默认只展开当前这一步；还不能做的灰着并写明前提；多个块的报告合成这一步的状态。
import { describe, expect, it } from 'vitest'
import {
  currentStepId,
  expandedSteps,
  keepOpenAfterFinish,
  mergeReports,
  resolveSteps,
  stepStateLabel,
  watchBusySteps,
  type BlockReport,
} from '../../src/character-steps'

const done: BlockReport = { state: 'done', summary: '3 段' }
const active: BlockReport = { state: 'active' }
const blocked = (hint: string): BlockReport => ({ state: 'blocked', hint })
const failed: BlockReport = { state: 'error', summary: '去混响失败' }

describe('stepStateLabel：四种状态的叫法', () => {
  it('已完成、进行中、出错、还不能做', () => {
    expect(stepStateLabel('done')).toBe('已完成')
    expect(stepStateLabel('active')).toBe('进行中')
    expect(stepStateLabel('error')).toBe('出错')
    expect(stepStateLabel('blocked')).toBe('还不能做')
  })
})

describe('mergeReports：一步里有几个块（例如 GSV 和 RVC），合成这一步的状态', () => {
  it('没有块：这一步不存在', () => {
    expect(mergeReports([])).toBeNull()
  })

  it('只有一个块：原样', () => {
    expect(mergeReports([done])).toMatchObject({ state: 'done', summary: ['3 段'] })
  })

  it('任何一个出错，这一步就是出错', () => {
    expect(mergeReports([done, failed, active])?.state).toBe('error')
  })

  it('有块正在跑（训练中），这一步是进行中，即使另一个块已有模型', () => {
    expect(mergeReports([done, { state: 'active', busy: true }])?.state).toBe('active')
  })

  it('一边已完成、另一边只是“可以做”：这一步算完成，不因为另一个引擎还没有模型就一直当成当前步骤', () => {
    expect(mergeReports([done, active])?.state).toBe('done')
  })

  it('都还没做、至少一边可以做：进行中', () => {
    expect(mergeReports([active, blocked('先清洗')])?.state).toBe('active')
  })

  it('都不能做：还不能做，前提取第一个块写的', () => {
    expect(mergeReports([blocked('先清洗'), blocked('先上传')])).toMatchObject({ state: 'blocked', hint: '先清洗' })
  })

  it('摘要按块的先后收齐，空的不要', () => {
    const merged = mergeReports([{ state: 'done', summary: 'TTS 2 个' }, active, { state: 'done', summary: '变声 1 个' }])
    expect(merged?.summary).toEqual(['TTS 2 个', '变声 1 个'])
  })

  it('任何一个块说自己可以展开，这一步就可以展开', () => {
    expect(mergeReports([{ state: 'blocked', hint: 'x', openable: true }])?.openable).toBe(true)
    expect(mergeReports([blocked('x')])?.openable).toBe(false)
  })
})

describe('resolveSteps：按顺序排好四步，没有块的步骤（插件关了）不出现', () => {
  it('只给了素材和模型：清洗校对和参考音频不出现', () => {
    const steps = resolveSteps({ material: [done], model: [done] })
    expect(steps.map((step) => step.id)).toEqual(['material', 'model'])
  })

  it('顺序固定：素材、清洗校对、模型、参考音频', () => {
    const steps = resolveSteps({ reference: [active], model: [active], clean: [active], material: [active] })
    expect(steps.map((step) => [step.id, step.title])).toEqual([
      ['material', '素材'],
      ['clean', '清洗校对'],
      ['model', '模型'],
      ['reference', '参考音频'],
    ])
  })

  it('清洗校对没做完时，模型这一步先灰着，写明前提，但仍可展开（可以直接导入已有的模型）', () => {
    const steps = resolveSteps({ material: [done], clean: [active], model: [active] })
    const model = steps.find((step) => step.id === 'model')!
    expect(model).toMatchObject({ state: 'blocked', openable: true })
    expect(model.hint).toContain('清洗出切片后可训练')
  })

  it('切片已经清洗出来、还没校对（清洗校对仍是进行中但已经就绪）：模型这一步可以做，变声此时就能训练', () => {
    const steps = resolveSteps({ material: [done], clean: [{ state: 'active', ready: true }], model: [active] })
    expect(steps.find((step) => step.id === 'model')).toMatchObject({ state: 'active' })
    // 当前步骤仍是清洗校对（还有切片没校对），模型不抢当前。
    expect(currentStepId(steps)).toBe('clean')
  })

  it('清洗出错且没有就绪标记（没有切片可用）：模型仍灰着', () => {
    const steps = resolveSteps({ material: [done], clean: [failed], model: [active] })
    expect(steps.find((step) => step.id === 'model')?.state).toBe('blocked')
  })

  it('清洗校对做完了：模型这一步成为进行中', () => {
    const steps = resolveSteps({ material: [done], clean: [done], model: [active] })
    expect(steps.find((step) => step.id === 'model')?.state).toBe('active')
  })

  it('模型已经有了：清洗校对后来又变成进行中（追加素材），模型仍是已完成，不被灰掉', () => {
    const steps = resolveSteps({ material: [done], clean: [active], model: [done] })
    expect(steps.find((step) => step.id === 'model')?.state).toBe('done')
  })

  it('模型正在训练：不被灰掉', () => {
    const steps = resolveSteps({ material: [done], clean: [active], model: [{ state: 'active', busy: true }] })
    expect(steps.find((step) => step.id === 'model')?.state).toBe('active')
  })

  it('数据集插件关了（没有清洗校对这一步）：模型不用等它', () => {
    const steps = resolveSteps({ model: [active] })
    expect(steps[0]).toMatchObject({ id: 'model', state: 'active' })
  })
})

describe('currentStepId：当前这一步 = 第一个进行中或出错的', () => {
  it('素材做完、清洗出错：当前是清洗校对', () => {
    const steps = resolveSteps({ material: [done], clean: [failed], model: [active] })
    expect(currentStepId(steps)).toBe('clean')
  })

  it('已完成的和还不能做的都跳过', () => {
    const steps = resolveSteps({ material: [done], clean: [done], model: [active], reference: [blocked('有了 GSV 模型后登记')] })
    expect(currentStepId(steps)).toBe('model')
  })

  it('全做完了：没有当前步骤', () => {
    expect(currentStepId(resolveSteps({ material: [done], clean: [done], model: [done] }))).toBeNull()
  })
})

describe('expandedSteps：默认只展开当前一步，用户点过的按用户的', () => {
  it('没点过：只有当前这一步展开', () => {
    const steps = resolveSteps({ material: [done], clean: [active], model: [active] })
    expect(expandedSteps(steps, {})).toEqual(['clean'])
  })

  it('用户展开了已完成的素材：素材和当前一步都展开', () => {
    const steps = resolveSteps({ material: [done], clean: [active], model: [active] })
    expect(expandedSteps(steps, { material: true })).toEqual(['material', 'clean'])
  })

  it('用户收起了当前这一步：它收起', () => {
    const steps = resolveSteps({ material: [done], clean: [active] })
    expect(expandedSteps(steps, { clean: false })).toEqual([])
  })

  it('还不能做的不展开，除非它可以展开且用户点开了', () => {
    const steps = resolveSteps({ material: [done], clean: [active], model: [active] })
    expect(expandedSteps(steps, { model: true })).toEqual(['clean', 'model'])
    const reference = resolveSteps({ material: [done], reference: [blocked('x')] })
    expect(expandedSteps(reference, { reference: true })).toEqual([])
  })
})

describe('训练做完时保持展开：模型这一步用户正看着，做完不随“只展开当前一步”收起', () => {
  const model = (busy: boolean, state: 'active' | 'done'): BlockReport => ({ state, busy })
  const steps = (busy: boolean, state: 'active' | 'done') => resolveSteps({ material: [done], clean: [done], model: [model(busy, state)] })

  it('watchBusySteps：记下“开着、而且在跑”的步骤；用户收起了就不再记', () => {
    expect(watchBusySteps(steps(true, 'active'), ['model'], [])).toEqual(['model'])
    expect(watchBusySteps(steps(true, 'active'), [], ['model'])).toEqual([])
    // 跑完之后仍记着，等“当前一步”变了再用。
    expect(watchBusySteps(steps(false, 'active'), ['model'], ['model'])).toEqual(['model'])
  })

  it('keepOpenAfterFinish：记着的、现在已完成、仍展开着的步骤保持展开', () => {
    expect(keepOpenAfterFinish(steps(false, 'done'), ['model'], ['model'])).toEqual(['model'])
  })

  it('没在跑时看着的不算；还没做完的不算；用户收起了的不算', () => {
    expect(keepOpenAfterFinish(steps(false, 'done'), ['model'], [])).toEqual([])
    expect(keepOpenAfterFinish(steps(false, 'active'), ['model'], ['model'])).toEqual([])
    expect(keepOpenAfterFinish(steps(false, 'done'), [], ['model'])).toEqual([])
  })

  it('只有模型这一步这样：别的步骤做完照常收起', () => {
    const all = resolveSteps({ material: [done], clean: [done], model: [active] })
    expect(keepOpenAfterFinish(all, ['material', 'clean'], ['material', 'clean'])).toEqual([])
  })
})
