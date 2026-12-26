// 清洗流水线：一个清洗任务的每一步就是一个清洗步骤插件。
// 插件能一次处理多份素材（runMany）就整批交去，否则按素材文件逐份处理。
//
// 每份素材在每一步各有一个产出目录：<任务目录>/<步骤>/<素材编号>/，里面是音频，隐藏文件 .texts.json 是认出的文本。
// 目录是写完后才改名放到位的，所以“目录在”就是“这份做完了”。
// 重试（从这一步继续）时，已完成的步骤整步跳过，出错那一步里已有产出目录的素材也跳过，只做剩下的。
// 目录按任务分开：重新发起清洗是新任务，不会错用旧任务的结果；任务成功后目录删掉。
//
// 只清洗发起时定下的那批素材；第一步之前在宿主把它们转成 WAV；
// 最后一步所有素材都做完后，把产出收成新切片，接在已有切片之后，已有的切片不动。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { ErrorCodes, type PreprocessStepProvider, type TaskTypeDefinition } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'
import type { MediaTools } from '@cyrano/server-util/media'
import { toWav } from './media'
import type { StepRegistry } from './steps'
import type { DatasetStore } from './store'

/** 清洗任务交给任务队列的参数：数据集编号和要清洗的素材编号，其余每次现读，重启后也能接着做。 */
export interface PreprocessPayload {
  datasetId: number
  materialIds: number[]
}

export interface PipelineDeps {
  store: DatasetStore
  registry: StepRegistry
  media: MediaTools
}

const TEXTS = '.texts.json'

function readTexts(dir: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(join(dir, TEXTS), 'utf8')) as Record<string, string>
  } catch {
    return {}
  }
}

function audioFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith('.')) : []
}

// 脚本出错时，给人看的原因取它输出的最后一行；没有就写退出码。
function reasonOf(error: unknown): string {
  const details = error instanceof AppError ? error.details : {}
  const text = [details.stderr, details.stdout, error instanceof Error ? error.message : String(error)]
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().split('\n').filter(Boolean).at(-1))
    .find(Boolean)
  const reason = text ?? (details.exitCode !== undefined ? `脚本退出码 ${String(details.exitCode)}` : '原因不明')
  return reason.length > 160 ? `${reason.slice(0, 160)}…` : reason
}

/** 某份素材在某一步出错：写明哪一步、哪份素材（文件名）、什么原因；脚本的原始输出留在 details 里。 */
function failure(error: unknown, provider: PreprocessStepProvider, material: { id: number; name: string }): AppError {
  const details = error instanceof AppError ? error.details : {}
  return new AppError(500, ErrorCodes.preprocessFailed, `${provider.title}在“${material.name}”出错：${reasonOf(error)}`, {
    ...details,
    step: provider.id,
    materialId: material.id,
    file: material.name,
  })
}

/** 先写到隐藏的临时目录，写完再改名放到位；中断后留下的半成品下次直接覆盖。 */
async function placeUnit(dir: string, write: (partial: string) => Promise<void>): Promise<void> {
  const partial = join(dirname(dir), `.${basename(dir)}.partial`)
  await rm(partial, { recursive: true, force: true })
  await mkdir(partial, { recursive: true })
  await write(partial)
  await rename(partial, dir)
}

export function preprocessTask({ store, registry, media }: PipelineDeps): TaskTypeDefinition<PreprocessPayload> {
  return {
    type: 'preprocess',
    async run({ task, step, payload, signal, progress, log }) {
      const dataset = store.get(payload.datasetId)
      if (!dataset) throw AppError.notFound('数据集不存在', ErrorCodes.datasetNotFound)
      const provider = registry.get(step)
      if (!provider) {
        throw AppError.conflict(`清洗步骤“${step}”所在的插件没有启用`, ErrorCodes.preprocessStepUnavailable, { step })
      }
      const index = task.steps.findIndex((item) => item.id === step)
      const previous = index > 0 ? task.steps[index - 1]!.id : null
      const base = store.preprocessDir(dataset.id, task.id)
      const materials = store.materialFiles(dataset.id, payload.materialIds)
      if (!materials.length) {
        throw new AppError(500, ErrorCodes.preprocessFailed, '要清洗的素材已经不在了，请重新发起清洗')
      }

      // 一份素材在这一步的输入：上一步的产出，或者第一步把素材转成的 WAV。
      const inputOf = async (material: { id: number; path: string }): Promise<string> => {
        if (previous) {
          const input = join(base, previous, String(material.id))
          if (!audioFiles(input).length) {
            throw new AppError(500, ErrorCodes.preprocessFailed, '上一步的产出不在了，请重新发起清洗', { input })
          }
          return input
        }
        const input = join(base, 'input', String(material.id))
        if (!existsSync(input)) {
          await placeUnit(input, (partial) =>
            toWav(material.path, join(partial, `${material.id}.wav`), media, { signal, onLine: log }),
          )
        }
        return input
      }

      // 这一份素材在这一步里做一遍：交给步骤插件，产出和文本放进产出目录。
      const runOne = async (input: string, output: string, report: (fraction: number) => void) => {
        await placeUnit(output, async (partial) => {
          const before = readTexts(input)
          log(`${provider.title}：${audioFiles(input).length} 个文件`)
          const result = await provider.run({
            dataset: { id: dataset.id, characterId: dataset.characterId, language: dataset.language },
            input,
            output: partial,
            texts: before,
            signal,
            progress: report,
            log,
          })
          if (signal.aborted) throw new Error('任务已中止')
          const produced = audioFiles(partial)
          if (!produced.length) {
            throw new AppError(500, ErrorCodes.preprocessFailed, `“${provider.title}”这一步没有产出任何音频`, { step })
          }
          // 文本没给就按文件名沿用上一步的。
          const texts = result?.texts ?? Object.fromEntries(produced.filter((name) => name in before).map((name) => [name, before[name]!]))
          await writeFile(join(partial, TEXTS), JSON.stringify(texts))
        })
      }
      const tempOf = (output: string) => join(dirname(output), `.${basename(output)}.partial`)
      const producedOf = (partial: string, title: string) => {
        const produced = audioFiles(partial)
        if (!produced.length) {
          throw new AppError(500, ErrorCodes.preprocessFailed, `“${title}”这一步没有产出任何音频`, { step })
        }
        return produced
      }

      let finished = 0
      const pending: typeof materials = []
      for (const material of materials) {
        const output = join(base, step, String(material.id))
        if (existsSync(output)) {
          finished += 1
          log(`${provider.title}：${material.name} 已经做完，跳过`)
          continue
        }
        pending.push(material)
      }

      // 能把多份放到一起做的步骤：一次交去，模型只加载一次；各份的产出照旧先写临时目录，做完再各就各位。
      // 插件每做完一份就可以报一声，那一份当场放到位，之后出错或取消，继续时不用重做它。
      if (provider.runMany && pending.length) {
        type Unit = { material: (typeof materials)[number]; output: string; partial: string; input: string; before: Record<string, string> }
        const batch: Unit[] = []
        const placed = new Set<number>()
        const start = finished
        const place = async (item: Unit, given: Record<string, string> | undefined) => {
          if (placed.has(item.material.id)) return
          const produced = producedOf(item.partial, provider.title)
          // 文本没给就按文件名沿用上一步的。
          const texts = given ?? Object.fromEntries(produced.filter((name) => name in item.before).map((name) => [name, item.before[name]!]))
          await writeFile(join(item.partial, TEXTS), JSON.stringify(texts))
          await rename(item.partial, item.output)
          placed.add(item.material.id)
          finished += 1
        }
        try {
          for (const material of pending) {
            if (signal.aborted) return
            const output = join(base, step, String(material.id))
            const partial = tempOf(output)
            await rm(partial, { recursive: true, force: true })
            await mkdir(partial, { recursive: true })
            const input = await inputOf(material)
            batch.push({ material, output, partial, input, before: readTexts(input) })
          }
          const files = batch.reduce((sum, item) => sum + audioFiles(item.input).length, 0)
          log(`${provider.title}：${batch.length} 份素材，共 ${files} 个文件，一次做完`)
          const result = await provider.runMany({
            dataset: { id: dataset.id, characterId: dataset.characterId, language: dataset.language },
            items: batch.map((item) => ({
              materialId: item.material.id,
              name: item.material.name,
              input: item.input,
              output: item.partial,
              texts: item.before,
            })),
            signal,
            progress: (fraction) => progress((start + fraction * batch.length) / materials.length),
            log,
            async done(materialId, texts) {
              const item = batch.find((unit) => unit.material.id === materialId)
              if (!item) throw new Error(`这一批里没有素材 ${materialId}`)
              await place(item, texts)
            },
          })
          if (signal.aborted) throw new Error('任务已中止')
          for (const item of batch) await place(item, result?.texts?.[item.material.id])
          progress(finished / materials.length)
        } catch (error) {
          const left = batch.filter((item) => !placed.has(item.material.id))
          for (const item of left) await rm(item.partial, { recursive: true, force: true })
          if (signal.aborted) return
          // 只剩一份没做完，出错的就是它；多份没做完时看插件有没有说是哪份，说不清就只说这一步出了什么，
          // 不把整批算到第一份头上。
          if (left.length === 1) throw failure(error, provider, left[0]!.material)
          const details = error instanceof AppError ? error.details : {}
          const failedAt = typeof details.materialId === 'number' ? details.materialId : null
          const material = batch.find((item) => item.material.id === failedAt)?.material
          if (material) throw failure(error, provider, material)
          throw new AppError(500, ErrorCodes.preprocessFailed, `${provider.title}出错：${reasonOf(error)}`, {
            ...details,
            step: provider.id,
          })
        }
      } else {
        for (const material of pending) {
          if (signal.aborted) return
          try {
            const input = await inputOf(material)
            log(`${provider.title}：${material.name}（第 ${finished + 1}/${materials.length} 份）`)
            await runOne(input, join(base, step, String(material.id)), (fraction) => progress((finished + fraction) / materials.length))
          } catch (error) {
            if (signal.aborted) return
            throw failure(error, provider, material)
          }
          finished += 1
          progress(finished / materials.length)
        }
      }
      if (signal.aborted) return

      // 最后一步全做完了：把各份素材的产出收成新切片。
      if (index === task.steps.length - 1) {
        const dirs = materials.map((material) => join(base, step, String(material.id)))
        const texts = Object.assign({}, ...dirs.map(readTexts)) as Record<string, string>
        const count = await store.appendSlices(dataset.id, dirs, texts, payload.materialIds)
        if (!count) throw new AppError(500, ErrorCodes.preprocessFailed, '清洗结束了，但没有得到任何切片')
        log(`清洗完成：新增 ${count} 段切片，都还没校对`)
        await rm(base, { recursive: true, force: true })
      }
    },
  }
}
