// GSV 适配联调用的后端：环境直接就绪，运行环境里的 python 和 GSV 源码换成替身。
// 另开一个控制口：GSV 没有面向前端的接口，由测试经控制口让后端拉起 GSV、查看留下了哪些进程。
import { createServer } from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startE2ECompute } from './compute'
import { createHost, createBuiltinPlugins } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, processesUnder, writeFakeModel } from '@cyrano/plugin-gsv/testing'

const root = fileURLToPath(new URL('../.test-output/e2e-gsv', import.meta.url)).replace(/\/$/, '')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
installFakeGsv(root)
const compute = await startE2ECompute(root, 'gsv')
const model = writeFakeModel(join(root, 'data', 'models'), '示例模型')

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 3103,
  webDist: null,
  definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), ...compute.builtins }),
})
console.log(`[e2e] gsv backend listening at ${host.url}`)

const control = createServer(async (req, res) => {
  const path = req.url ?? ''
  res.setHeader('content-type', 'application/json')
  try {
    // 像推理那样按需拉起 GSV 并装上模型。
    if (path === '/start') {
      const gsv = host.ctx.get('gsv')
      if (!gsv) throw new Error('GSV 适配插件没有开着')
      await gsv.loadModel(model)
      res.end(JSON.stringify(gsv.status()))
      return
    }
    // 运行目录下还有哪些进程（宿主自己除外）。
    if (path === '/processes') {
      res.end(JSON.stringify(processesUnder(root).filter((item) => item.pid !== process.pid)))
      return
    }
    res.statusCode = 404
    res.end('{}')
  } catch (error) {
    res.statusCode = 500
    res.end(JSON.stringify({ error: String(error) }))
  }
})
control.listen(3104, '127.0.0.1')

const shutdown = async () => {
  control.close()
  await host.close()
  await compute.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
