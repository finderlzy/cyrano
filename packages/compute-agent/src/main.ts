// 计算容器的进程入口：读环境清单，起接收计算任务的程序，收到退出信号时停掉所有进程再退出。
//
// 环境变量：
//   CYRANO_COMPUTE_ENVIRONMENTS  环境清单（JSON 文件），默认 /opt/cyrano/environments.json
//   CYRANO_COMPUTE_HOST          监听地址，默认 0.0.0.0（容器里）
//   CYRANO_COMPUTE_PORT          端口，默认 3300
//   CYRANO_COMPUTE_TOKEN         口令；设了，除 /health 外的请求都要带 Authorization: Bearer <口令>。不设就不认证
//   CYRANO_COMPUTE_WORK          临时工作目录，默认 /var/cyrano/work
//   CYRANO_COMPUTE_CACHE         模型缓存，默认 /var/cyrano/cache
//   CYRANO_COMPUTE_CACHE_SEED    只读的预置缓存（布局同缓存），主缓存没有的模型文件从这里用；不给就不用
//   CYRANO_COMPUTE_GPU           1 或 0，直接指定显卡能不能用；不给就自己检测（设备、驱动、torch 能不能用）
//   CYRANO_COMPUTE_DRIVER_DIR    显卡驱动（libcuda.so.1）所在的目录；给了只看这里，不给就自己找
//   CYRANO_COMPUTE_WORKSPACE_TTL_MS  工作目录多久没人访问就删，默认一分钟
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { startAgent } from './agent'
import { ModelStore } from './models'
import type { EnvironmentSpec } from './environments'

const manifestFile = process.env.CYRANO_COMPUTE_ENVIRONMENTS ?? '/opt/cyrano/environments.json'
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { environments: Record<string, EnvironmentSpec> }

// 清单里的相对路径相对清单所在目录。
const base = dirname(resolve(manifestFile))
const absolute = (path: string) => (isAbsolute(path) ? path : resolve(base, path))
const environments = Object.fromEntries(
  Object.entries(manifest.environments).map(([name, spec]) => [
    name,
    { ...spec, python: absolute(spec.python), root: absolute(spec.root) },
  ]),
)

const cacheDir = process.env.CYRANO_COMPUTE_CACHE ?? '/var/cyrano/cache'

// 离线包：node agent.mjs models export|import <文件>。给网络不好的用户把下好的模型带到别处，不起服务。
if (process.argv[2] === 'models') {
  const [, , , action, file] = process.argv
  if ((action !== 'export' && action !== 'import') || !file) {
    console.error('用法：agent.mjs models export|import <离线包文件>')
    process.exit(2)
  }
  const store = new ModelStore({ cacheDir, environments })
  if (action === 'export') {
    console.log(`已打包 ${await store.exportPack(file)} 个模型文件：${file}`)
  } else {
    const result = await store.importPack(file)
    console.log(`导入 ${result.imported.length} 个，已有而跳过 ${result.skipped.length} 个，核对不过而拒绝 ${result.rejected.length} 个`)
    for (const path of result.rejected) console.error(`拒绝：${path}`)
    if (result.rejected.length) process.exitCode = 1
  }
  process.exit()
}

const workDir = process.env.CYRANO_COMPUTE_WORK ?? '/var/cyrano/work'
// 上次留下的工作目录都是没做完的任务，直接清掉；模型缓存保留。
await rm(workDir, { recursive: true, force: true })

const agent = await startAgent({
  host: process.env.CYRANO_COMPUTE_HOST ?? '0.0.0.0',
  port: Number(process.env.CYRANO_COMPUTE_PORT ?? 3300),
  workDir,
  cacheDir,
  seedDir: process.env.CYRANO_COMPUTE_CACHE_SEED || undefined,
  environments,
  token: process.env.CYRANO_COMPUTE_TOKEN || undefined,
  gpu: process.env.CYRANO_COMPUTE_GPU === undefined ? undefined : process.env.CYRANO_COMPUTE_GPU === '1',
  gpuDetect: { driverDir: process.env.CYRANO_COMPUTE_DRIVER_DIR || undefined },
  workspaceTtlMs: process.env.CYRANO_COMPUTE_WORKSPACE_TTL_MS ? Number(process.env.CYRANO_COMPUTE_WORKSPACE_TTL_MS) : undefined,
})
console.log(`cyrano 计算容器已启动：${agent.url}`)
for (const [name, spec] of Object.entries(environments)) console.log(`环境 ${name}：${spec.root}`)
void agent.gpuSettled.then((gpu) => console.log(`显卡：${gpu.state}${gpu.driverDir ? `，驱动目录 ${gpu.driverDir}` : ''}${gpu.reason ? `，${gpu.reason}` : ''}`))

const shutdown = async () => {
  await agent.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
