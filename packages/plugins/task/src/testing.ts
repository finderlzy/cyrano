// 测试用的“探针”插件：登记一种只在测试里存在的任务类型，用来验证排队、互斥、取消、重试、重启。
// 它的每一步都经计算端在 GSV 环境里跑一个真的 Python 脚本，
// 所以取消、关插件、宿主退出时走的是和真实任务相同的进程清理路径。
// 不在内置插件名单里，只由测试和联调脚本装上。
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import { ErrorCodes, type PluginManifest, type TaskResource } from '@cyrano/shared'
import { AppError, json, readJsonObject } from '@cyrano/server-util'

export const probeScript = fileURLToPath(new URL('../testing/probe_step.py', import.meta.url))

/** 探针任务每一步的做法。 */
export interface ProbeStep {
  id: string
  name: string
  /** 这一步跑多久，秒。 */
  seconds: number
  /** always 每次都失败；once 只有第一次失败（用来验证重试）。 */
  fail?: 'always' | 'once'
  /** 在显卡上占一块显存。只在真实环境里用。 */
  gpu?: boolean
}

export interface ProbePayload {
  steps: Record<string, ProbeStep>
}

export interface ProbeState {
  /** 执行过的步骤，写法 "任务编号:步骤编号"，按开始的先后排列。 */
  runs: string[]
  /** 同一时刻最多有几个步骤在跑。 */
  maxRunning: number
  /** 每一步脚本进程的编号，写法同上。 */
  pids: Record<string, number>
}

export interface ProbeOptions {
  /** 插件名，默认 task-probe。 */
  name?: string
  /** 任务类型，默认 probe。 */
  type?: string
}

/** 造一个探针插件的定义，可以直接放进宿主的插件名单。 */
export function createTaskProbe(options: ProbeOptions = {}): {
  manifest: PluginManifest
  plugin: { name: string; inject: string[]; apply(ctx: Context): void }
  state: ProbeState
} {
  const name = options.name ?? 'task-probe'
  const type = options.type ?? 'probe'
  const prefix = `/api/${name}`
  const state: ProbeState = { runs: [], maxRunning: 0, pids: {} }
  // 同一个步骤失败过几次，用来实现“只失败一次”。
  const failures = new Map<string, number>()
  let running = 0

  return {
    state,
    manifest: {
      name,
      title: '任务探针',
      version: '0.0.0',
      description: '测试用：一种只在测试里存在的任务类型',
      layer: 'feature',
      dependencies: ['task', 'compute'],
      apiPrefixes: [prefix],
      hasClient: false,
      defaultEnabled: true,
    },
    plugin: {
      name,
      inject: ['server', 'task', 'compute'],
      apply(ctx: Context) {
        ctx.task.define<ProbePayload>({
          type,
          async run(context) {
            const key = `${context.task.id}:${context.step}`
            const step = context.payload.steps[context.step]
            if (!step) throw new Error(`探针没有这一步：${context.step}`)
            const fail = step.fail === 'always' || (step.fail === 'once' && !failures.get(key))
            if (fail) failures.set(key, (failures.get(key) ?? 0) + 1)
            state.runs.push(key)
            running += 1
            state.maxRunning = Math.max(state.maxRunning, running)
            try {
              const args = ['--seconds', String(step.seconds), '--label', key]
              if (fail) args.push('--fail')
              if (step.gpu) args.push('--gpu')
              const result = await ctx.compute.withWorkspace(async (ws) => {
                await ws.upload('probe_step.py', probeScript)
                return ws.run({
                  environment: 'gsv',
                  script: { path: 'probe_step.py' },
                  args,
                  signal: context.signal,
                  onProgress: (fraction) => context.progress(fraction),
                  onLine(line) {
                    const pid = /pid=(\d+)/.exec(line)
                    if (pid) state.pids[key] = Number(pid[1])
                    context.log(line)
                  },
                })
              })
              if (result.code !== 0) {
                throw new AppError(502, ErrorCodes.gsvScriptFailed, 'GSV 环境里的脚本运行失败：probe_step.py', {
                  exitCode: result.code,
                  stderr: result.stderr.slice(-4000),
                })
              }
            } finally {
              running -= 1
            }
          },
        })

        // 发起一个探针任务。真实的业务接口返回业务资源，这里没有业务资源，直接返回任务。
        ctx.server.post(`${prefix}/tasks`, async (req, res) => {
          const body = await readJsonObject(req)
          const steps = body.steps as ProbeStep[] | undefined
          if (!Array.isArray(steps) || !steps.length) throw AppError.badRequest('steps 不能为空')
          const target = (body.target as TaskResource | undefined) ?? { type: 'probe', id: state.runs.length + 1 }
          const task = ctx.task.enqueue<ProbePayload>({
            type,
            target,
            uses: (body.uses as TaskResource[] | undefined) ?? [],
            belongsTo: (body.belongsTo as TaskResource | undefined) ?? undefined,
            steps: steps.map((step) => ({ id: step.id, name: step.name })),
            payload: { steps: Object.fromEntries(steps.map((step) => [step.id, step])) },
          })
          json(res, 202, task)
        })

        ctx.server.get(`${prefix}/state`, async (_req, res) => {
          json(res, 200, state)
        })
      },
    },
  }
}
