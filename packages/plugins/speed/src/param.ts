// 语速参数：经 GSV 的语速参数调整，不靠挑参考音频。范围取 GSV 官方界面的滑块范围。
import { ttsSpeedRange, type InferenceParamProvider } from '@cyrano/shared'

export const speedParam: InferenceParamProvider = {
  name: 'speed',
  title: '语速',
  description: '语速倍数，1 为原速，越大越快。',
  min: ttsSpeedRange.min,
  max: ttsSpeedRange.max,
  step: ttsSpeedRange.step,
  default: ttsSpeedRange.default,
  apply({ value, options }) {
    options.speed = value
  },
}
