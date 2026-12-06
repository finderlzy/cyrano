import type { PluginManifest } from '@cyrano/shared'

export const manifest: PluginManifest = {
  name: 'gsv-optimize',
  title: 'GSV 推理优化',
  version: '0.0.0',
  description: '给 GSV 推理服务打补丁，降显存、提速：换模型先释放旧模型、显存只留一份 GPT、按需加载 BERT 和 HuBERT、缓存说话人特征。关掉后就是原版。',
  layer: 'small',
  dependencies: ['gsv'],
  apiPrefixes: [],
  hasClient: false,
  defaultEnabled: true,
}
