// 重新识别：只挑质检提示里有 text_empty 或 speech_rate、还没剔除的切片，再跑一遍语音识别并更新文本。
// 复用数据集的语音识别步骤（一次识别多段，模型只加载一次）；临时音频放在中间产物目录，任务结束就清掉。
import { copyFile, link, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ErrorCodes, type PreprocessStepItem, type Slice, type TaskTypeDefinition } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { StepRegistry } from './steps'
import type { DatasetStore } from './store'

/** 重新识别交给任务队列的参数：数据集和这次要重新识别的切片编号。 */
export interface ReRecognizePayload {
  datasetId: number
  sliceIds: number[]
}

export function reRecognizeTask({
  store,
  registry,
}: {
  store: DatasetStore
  registry: StepRegistry
}): TaskTypeDefinition<ReRecognizePayload> {
  return {
    type: 're-recognize',
    async run({ task, payload, signal, progress, count, log }) {
      const dataset = store.get(payload.datasetId)
      if (!dataset) throw AppError.notFound('数据集不存在', ErrorCodes.datasetNotFound)
      const provider = registry.get('asr')
      if (!provider) {
        throw AppError.conflict('语音识别这一步所在的插件没有启用', ErrorCodes.preprocessStepUnavailable, { step: 'asr' })
      }
      // 排队期间切片可能被改过：剔除的不再识别，已经不在的跳过。
      const slices: Array<Slice & { path: string }> = []
      for (const id of payload.sliceIds) {
        const slice = store.findSlice(id)
        if (slice && slice.datasetId === dataset.id && !slice.excluded) slices.push(slice)
      }
      if (!slices.length) {
        throw new AppError(409, ErrorCodes.datasetNothingToRecognize, '没有需要重新识别的切片')
      }

      const base = join(store.workDir(dataset.id), 'recognize', String(task.id))
      const items: Array<{ slice: Slice & { path: string }; item: PreprocessStepItem }> = []
      try {
        for (const slice of slices) {
          const input = join(base, 'in', String(slice.id))
          const output = join(base, 'out', String(slice.id))
          await mkdir(input, { recursive: true })
          await mkdir(output, { recursive: true })
          const file = `${slice.id}.wav`
          // 同一块磁盘上用硬链接，省得复制；不行再复制。
          await link(slice.path, join(input, file)).catch(() => copyFile(slice.path, join(input, file)))
          items.push({ slice, item: { materialId: slice.id, name: `第 ${slice.index} 段`, input, output, texts: {} } })
        }
        log(`重新识别：${items.length} 段切片`)
        const updates: Array<{ id: number; text: string }> = []
        if (provider.runMany) {
          // 插件逐份报做完时给的文本先记下，和返回的合在一起用。
          const reported: Record<number, Record<string, string>> = {}
          const result = await provider.runMany({
            dataset: { id: dataset.id, characterId: dataset.characterId, language: dataset.language },
            items: items.map(({ item }) => item),
            signal,
            progress,
            log,
            async done(materialId, texts) {
              if (texts) reported[materialId] = texts
            },
          })
          const texts = { ...reported, ...result?.texts }
          for (const { slice } of items) {
            const text = texts[slice.id]?.[`${slice.id}.wav`]
            if (text !== undefined) updates.push({ id: slice.id, text })
          }
          count(items.length, items.length)
        } else {
          // 没有批量识别的步骤就逐段调用；慢一些，但和清洗时用的是同一个步骤。
          for (const [index, { slice, item }] of items.entries()) {
            if (signal.aborted) return
            const result = await provider.run({
              dataset: { id: dataset.id, characterId: dataset.characterId, language: dataset.language },
              ...item,
              signal,
              progress: (fraction) => progress((index + fraction) / items.length),
              log,
            })
            const text = result?.texts?.[`${slice.id}.wav`]
            if (text !== undefined) updates.push({ id: slice.id, text })
            count(index + 1, items.length)
          }
        }
        if (signal.aborted) return
        for (const update of updates) store.updateSlice(update.id, { text: update.text })
        log(`重新识别完成：更新 ${updates.length} 段`)
      } finally {
        await rm(base, { recursive: true, force: true })
      }
    },
  }
}
