// 以独立进程运行的宿主，退出方式和 packages/host/src/main.ts 相同。
// 参数是运行目录和计算容器的地址；启动后拉起 GSV，输出 GSV_RUNNING。
// 测试用它检查宿主退出、被强杀后计算容器里的推理服务会不会停下。推理服务空闲一秒就停。
import { join } from 'node:path'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeMedia } from '@cyrano/server-util/testing'
import { writeFakeModel } from '@cyrano/plugin-gsv/testing'

const root = process.argv[2]!
const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 0,
  webDist: null,
  quiet: true,
  definitions: createBuiltinPlugins({
    environmentCheck: createReadyCheck(),
    compute: { url: process.argv[3]!, pollMs: 100 },
    gsv: { idleMs: 1000 },
    media: installFakeMedia(join(root, 'fake-media')),
  }),
})
await host.ctx.get('gsv')!.start(writeFakeModel(join(root, 'models'), 'start'))
console.log('GSV_RUNNING')

const shutdown = async () => {
  await host.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
