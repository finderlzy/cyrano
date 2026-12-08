// 用计算容器的镜像（pnpm compute:build 做的）单独起一个容器给联调后端用，环境是替身。
//
// 替身是 node 脚本，要在容器里按原样的路径找到它们，所以只读挂进去的有：仓库（替身的代码）、
// 替身 GSV 目录（替身的行为开关和运行记录，可写）、替身清洗环境的模型目录。宿主的用户数据目录（root/data）不挂。
// 探针任务的脚本要一个真的 Python，用 pnpm compute:stage 做好的清洗环境和它依托的基础环境（只读挂）。
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeComputeEnvironments, type FakeCompute } from '@cyrano/plugin-gsv/testing'
import { installFakeMedia } from '@cyrano/server-util/testing'
import { CONTAINER_BASE, cacheLayout } from '@cyrano/compute-image'

const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const fakePython = join(repoRoot, 'packages', 'plugins', 'gsv', 'testing', 'fake-python.mjs')
const stage = process.env.CYRANO_COMPUTE_STAGE ?? cacheLayout().stage
const image = process.env.CYRANO_COMPUTE_IMAGE ?? 'cyrano-compute:dev'

export async function startDockerCompute(root: string, name: string): Promise<FakeCompute> {
  const container = `cyrano-e2e-${name}`
  // 容器里的替身 python：用容器自己的 node 跑仓库里的替身脚本。
  const bin = join(root, 'docker-env', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'python'), `#!/bin/sh\nCYRANO_FAKE_GSV=${JSON.stringify(join(root, 'gsv'))} exec node ${JSON.stringify(fakePython)} "$@"\n`)
  chmodSync(join(bin, 'python'), 0o755)

  const mounts = existsSync(join(stage, 'mounts.json'))
    ? (JSON.parse(readFileSync(join(stage, 'mounts.json'), 'utf8')) as Array<{ host: string; container: string }>)
    : []
  // 清洗环境是指向基础环境的虚拟环境，两个都按原来的容器路径挂进去，解释器的链接才接得上。
  const realPython = mounts.find((mount) => mount.container.endsWith('/clean/python'))
  const realMounts = realPython ? mounts.filter((mount) => mount === realPython || mount.container === CONTAINER_BASE) : []
  const extraVars: Record<string, string> = realPython ? { CYRANO_FAKE_PYTHON: `${realPython.container}/bin/python` } : {}

  const environments = fakeComputeEnvironments(root)
  for (const spec of Object.values(environments)) {
    spec.python = join(bin, 'python')
    spec.vars = { ...spec.vars, ...extraVars }
  }
  writeFileSync(join(root, 'docker-environments.json'), JSON.stringify({ environments }))

  execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
  const ttl = process.env.CYRANO_E2E_WORKSPACE_TTL_MS
  const args = [
    'run', '-d', '--rm', '--name', container,
    '--user', `${process.getuid!()}:${process.getgid!()}`,
    '-p', '127.0.0.1::3300',
    '--shm-size', '2g',
    '-e', `CYRANO_COMPUTE_ENVIRONMENTS=${join(root, 'docker-environments.json')}`,
    '-e', 'CYRANO_COMPUTE_WORK=/tmp/cyrano/work',
    '-e', 'CYRANO_COMPUTE_CACHE=/tmp/cyrano/cache',
    '-e', 'CYRANO_COMPUTE_GPU=1',
    ...(ttl ? ['-e', `CYRANO_COMPUTE_WORKSPACE_TTL_MS=${ttl}`] : []),
    '-v', `${repoRoot}:${repoRoot}:ro`,
    '-v', `${join(root, 'gsv')}:${join(root, 'gsv')}`,
    '-v', `${join(root, 'clean-env')}:${join(root, 'clean-env')}:ro`,
    '-v', `${join(root, 'docker-env')}:${join(root, 'docker-env')}:ro`,
    '-v', `${join(root, 'docker-environments.json')}:${join(root, 'docker-environments.json')}:ro`,
    ...realMounts.flatMap((mount) => ['-v', `${mount.host}:${mount.container}:ro`]),
    image,
  ]
  execFileSync('docker', args, { stdio: 'ignore' })
  const port = execFileSync('docker', ['port', container, '3300/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop()
  const url = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 30_000
  for (;;) {
    const ok = await fetch(`${url}/health`).then((response) => response.ok, () => false)
    if (ok) break
    if (Date.now() > deadline) throw new Error(`计算容器 ${container} 没有起来`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  console.log(`[e2e] compute container ${container} at ${url}`)
  return {
    agent: { url, gpuSettled: Promise.resolve({ state: 'ready', driverDir: null, reason: null }), close: async () => undefined },
    url,
    builtins: { compute: { url, pollMs: 100 }, media: installFakeMedia(join(root, 'fake-media')) },
    close: async () => {
      execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
    },
  }
}
