// 联调后端用的计算容器：默认在后端进程里起计算容器程序（环境是替身）；
// 设了 CYRANO_E2E_COMPUTE=docker 就改为用计算容器的镜像单独起一个容器，环境照样是替身，宿主经网络把计算交过去。
// 两种方式下宿主的用户数据目录都不在计算容器里。
import { startFakeCompute, type FakeCompute } from '@cyrano/plugin-gsv/testing'
import { startDockerCompute } from './compute-docker'

export async function startE2ECompute(root: string, name: string): Promise<FakeCompute> {
  if (process.env.CYRANO_E2E_COMPUTE === 'docker') return startDockerCompute(root, name)
  const ttl = Number(process.env.CYRANO_E2E_WORKSPACE_TTL_MS ?? 0)
  return startFakeCompute(root, ttl ? { workspaceTtlMs: ttl } : {})
}
