// 骨架联调用的后端：环境直接就绪，不关心环境本身。
import { rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'

const dataDir = fileURLToPath(new URL('../.test-output/e2e-data', import.meta.url))
rmSync(dataDir, { recursive: true, force: true })

const host = await createHost({
  rootDir: dataDir,
  dataDir,
  port: 3100,
  webDist: null,
  // 骨架不用计算，计算端指向一个连不上的地址，免得碰到本机真起着的计算容器。
  definitions: createBuiltinPlugins({
    environmentCheck: createReadyCheck(),
    enableDemo: true,
    compute: { url: 'http://127.0.0.1:1' },
  }),
})
console.log(`[e2e] backend listening at ${host.url}`)

const shutdown = async () => {
  await host.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
