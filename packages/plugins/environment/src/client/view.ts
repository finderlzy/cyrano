// 环境页用到的文字。和界面分开，方便单独测试。
import type { ComputeGpuStatus, EnvironmentAvailability, EnvironmentState, EnvironmentStepState } from '@cyrano/shared'

const stateLabels: Record<EnvironmentState, string> = {
  ready: '就绪',
  not_ready: '没就绪',
}

export function stateLabel(state: EnvironmentState): string {
  return stateLabels[state]
}

const stepLabels: Record<EnvironmentStepState, string> = {
  pending: '未完成',
  running: '检测中',
  done: '已完成',
  failed: '失败',
}

export function stepLabel(state: EnvironmentStepState): string {
  return stepLabels[state]
}

const connectionLabels: Record<EnvironmentStepState, string> = {
  pending: '未检测',
  running: '检测中',
  done: '已连接',
  failed: '连不上',
}

/** 计算端地址旁的连接状态。 */
export function connectionLabel(state: EnvironmentStepState): string {
  return connectionLabels[state]
}

/** 一份环境的就绪情况：就绪，或未就绪加原因。 */
export function availabilityText(environment: EnvironmentAvailability): string {
  if (environment.available) return '就绪'
  return environment.reason ? `未就绪：${environment.reason}` : '未就绪'
}

/** 文件大小的写法：按 MB 或 GB。 */
export function sizeText(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

/** 一个模型的状态：已下载，或缺几个文件、还差多少。 */
export function modelLabel(model: { files: Array<{ size: number; present: boolean }> }): string {
  const missing = model.files.filter((file) => !file.present)
  if (!missing.length) return '已下载'
  const size = sizeText(missing.reduce((sum, file) => sum + file.size, 0))
  return missing.length === model.files.length ? `未下载（${size}）` : `缺 ${missing.length} 个文件（${size}）`
}

/** 一段提示：text 是说明，code 是要照着敲或填的内容。 */
export interface GpuNoticeLine {
  text: string
  code?: string
}

const DIR = '/那个目录'

/** 显卡不能用时的提示：一句概要加几条说明。能用时返回 null。给不懂技术的用户看，说怎么办。 */
export function gpuNotice(gpu: ComputeGpuStatus | null): { summary: string; lines: GpuNoticeLine[] } | null {
  if (!gpu || gpu.state === 'ready') return null
  if (gpu.state === 'checking') return { summary: '正在检查显卡能不能用……', lines: [] }
  if (gpu.state === 'none') return { summary: gpu.reason ?? '计算端没有显卡，计算都用 CPU 跑，会比较慢。', lines: [] }
  if (gpu.state === 'unusable') {
    return { summary: `显卡用不了，现在用 CPU 跑，会很慢。原因：${gpu.reason ?? '不明'}`, lines: [] }
  }
  return {
    summary: `没有找到显卡驱动，现在用 CPU 跑，会很慢。${gpu.reason ? `（${gpu.reason}）` : ''}`,
    lines: [
      { text: '第一步：在计算端那台机器上运行下面的命令，找驱动所在的目录。', code: "find / -name 'libcuda.so.1' 2>/dev/null" },
      { text: '去掉输出结尾的 /libcuda.so.1，剩下的就是驱动目录。如果没有任何输出，说明那台机器没装显卡驱动，要先装驱动。' },
      { text: `第二步：把驱动目录填进去（下面用 ${DIR} 代表它），按计算端的部署方式选一种。` },
      { text: 'Kaggle 笔记本：把启动计算端的代码改成下面这样，然后重新 Save Version。', code: `ck.start_agent(driver_dir='${DIR}')` },
      {
        text: '用 compose.yaml 部署：在计算端（compute）的 environment 下加下面一行，然后运行 docker compose up -d。',
        code: `CYRANO_COMPUTE_DRIVER_DIR: ${DIR}`,
      },
      { text: '直接启动计算端：在启动命令的最前面加上下面的内容。', code: `CYRANO_COMPUTE_DRIVER_DIR=${DIR}` },
    ],
  }
}
