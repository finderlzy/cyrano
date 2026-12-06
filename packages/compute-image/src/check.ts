// 检查计算容器：一是起容器时挂了什么（只能有只读的环境、模型和模型缓存卷，不能有用户数据），
// 二是经计算端在每份环境里跑一遍检查脚本，看里面有什么、没有什么（GSV 环境里不能有清洗用的代码、模型和依赖），
// 以及环境自己那层有没有盖住基础环境的包。
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ComputeClient } from '@cyrano/plugin-compute/client'
import { CONTAINER_ENVS, type EnvironmentDefinition } from './index'

const checkScript = fileURLToPath(new URL('../scripts/env_check.py', import.meta.url))
const layerScript = fileURLToPath(new URL('../scripts/layer_check.py', import.meta.url))

export interface EnvironmentReport {
  environment: string
  ok: boolean
  problems: string[]
  found: Record<string, unknown>
}

/** 经计算端在每份环境里跑检查脚本。 */
export async function checkEnvironments(url: string, definitions: EnvironmentDefinition[]): Promise<EnvironmentReport[]> {
  const client = new ComputeClient({ url })
  await client.refresh()
  const reports: EnvironmentReport[] = []
  for (const definition of definitions) {
    const result = await client.withWorkspace(async (ws) => {
      await ws.upload('env_check.py', checkScript)
      await ws.upload('layer_check.py', layerScript)
      await ws.write('spec.json', JSON.stringify({ ...definition.check, requires: definition.requires }))
      return ws.run({
        environment: definition.name,
        script: { path: 'env_check.py' },
        args: ['{{workspace}}/spec.json', '{{source}}'],
      })
    })
    const last = result.stdout.trim().split('\n').pop() ?? ''
    try {
      const answer = JSON.parse(last) as { ok: boolean; problems: string[]; found: Record<string, unknown> }
      reports.push({ environment: definition.name, ...answer })
    } catch {
      reports.push({ environment: definition.name, ok: false, problems: [`检查脚本没有给出结果：${result.stderr.slice(-2000)}`], found: {} })
    }
  }
  return reports
}

export interface MountReport {
  ok: boolean
  problems: string[]
  mounts: Array<{ type: string; source: string; destination: string; readOnly: boolean }>
}

/** 看容器实际挂了什么：绑定挂载只能是只读的环境和模型，卷只能是模型缓存。 */
export function checkMounts(container: string): MountReport {
  const raw = execFileSync('docker', ['inspect', '-f', '{{json .Mounts}}', container], { encoding: 'utf8' })
  const mounts = (JSON.parse(raw) as Array<{ Type: string; Source: string; Destination: string; RW: boolean; Name?: string }>).map(
    (item) => ({ type: item.Type, source: item.Name ?? item.Source, destination: item.Destination, readOnly: !item.RW }),
  )
  const problems: string[] = []
  for (const mount of mounts) {
    if (mount.type === 'bind') {
      if (!mount.readOnly) problems.push(`可写的绑定挂载：${mount.source} -> ${mount.destination}`)
      if (!mount.destination.startsWith(`${CONTAINER_ENVS}/`) && mount.destination !== '/usr/bin/nvidia-smi' && !mount.destination.startsWith('/usr/lib/')) {
        problems.push(`环境以外的绑定挂载：${mount.source} -> ${mount.destination}`)
      }
    } else if (mount.type === 'volume') {
      if (mount.destination !== '/var/cyrano/cache') problems.push(`模型缓存以外的卷：${mount.source} -> ${mount.destination}`)
    } else {
      problems.push(`不认识的挂载：${mount.type} ${mount.destination}`)
    }
  }
  return { ok: problems.length === 0, problems, mounts }
}
