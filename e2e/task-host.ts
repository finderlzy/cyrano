// 任务队列联调用的宿主进程：环境直接就绪，GSV 是替身，多装一个只在测试里存在的探针插件。
// 由 e2e/task-backend.ts 拉起，可以被它强杀再重启，用来验证“重启不丢”。
import { join } from 'node:path'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { createTaskProbe } from '@cyrano/plugin-task/testing'
import { installFakeMedia } from '@cyrano/server-util/testing'

const root = process.argv[2]!
const port = Number(process.argv[3])
const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port,
  webDist: null,
  definitions: [
    ...createBuiltinPlugins({
      environmentCheck: createReadyCheck(),
      compute: { url: process.argv[4]!, pollMs: 100 },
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
