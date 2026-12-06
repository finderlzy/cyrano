// 环境页联调用的后端：环境的就绪与否由控制口随时改，起初是没就绪。
// 不连计算容器：这套只验证页面怎样显示计算端报告的情况和门禁，计算端的报告本身另有接口测试。
import { createServer } from 'node:http'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHost, createBuiltinPlugins } from '@cyrano/host'


const root = fileURLToPath(new URL('../.test-output/e2e-env', import.meta.url))
rmSync(root, { recursive: true, force: true })

type Problem = { code: string; message: string; details: Record<string, unknown> } | null
let problem: Problem = {
  code: 'environment_not_ready',
  message: '连不上计算容器 http://127.0.0.1:3300',
  details: {},
}

const host = await createHost({
  rootDir: root,
  dataDir: join(root, 'data'),
  port: 3101,
  webDist: null,
  definitions: createBuiltinPlugins({
    environmentCheck: async () => problem,
    enableDemo: true,
    compute: { url: 'http://127.0.0.1:1' },
  }),
})
console.log(`[e2e] environment backend listening at ${host.url}`)

const control = createServer((req, res) => {
  const path = req.url ?? ''
  if (path === '/heal') problem = null
  else if (path === '/break') {
    problem = { code: 'environment_not_ready', message: '计算容器里的 GSV 环境不可用', details: {} }
  } else {
    res.statusCode = 404
    res.end()
    return
  }
  res.end('ok')
})
control.listen(3102, '127.0.0.1')

const shutdown = async () => {
  control.close()
  await host.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
