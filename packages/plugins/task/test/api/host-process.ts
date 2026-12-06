// 以独立进程运行的宿主（带探针插件），退出方式和 packages/host/src/main.ts 相同。
// 参数是运行目录和计算容器的地址；启动后输出 READY 和地址。测试用它检查宿主被强杀后任务和进程的情况。
import { join } from 'node:path'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeMedia } from '@cyrano/server-util/testing'
import { createTaskProbe } from '../../src/testing'

const root = process.argv[2]!
const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: [
    ...createBuiltinPlugins({
      environmentCheck: createReadyCheck(),
      compute: { url: process.argv[3]!, pollMs: 100 },
      media: installFakeMedia(join(root, 'fake-media')),
    }),
    createTaskProbe(),
  ],
})
console.log(`READY ${host.url}`)

const shutdown = async () => {
  await host.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
