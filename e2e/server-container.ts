// 服务器容器与一键启动的真实验证（手动跑：pnpm tsx e2e/server-container.ts）。
//
// 用真的服务器容器镜像（cyrano-server:latest）和真的编排文件，经 docker compose 起两个容器：
//   一、先用宿主代码做出一份“旧 data 目录”（一个角色、一项插件开关），用导入命令导进命名卷；
//   二、compose up：服务器容器 + 计算容器；
//   三、浏览器能打开的页面、接口、数据库里的旧数据、环境就绪、容器之间的联通、重启后数据还在、计算容器不挂用户数据。
// 计算容器暂时用本机开发用的镜像和挂载（cyrano-compute:dev，环境用 compute:stage 做的目录）代替真正做进镜像的环境，
// 显卡用挂设备文件的覆盖文件；卷名、项目名都换成 verify 专用的，不碰真正的 cyrano-data。
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBuiltinPlugins, createHost } from '@cyrano/host'
import { createReadyCheck } from '@cyrano/plugin-environment/testing'
import { checkMounts } from '@cyrano/compute-image/check'
import { cacheLayout, gpuSetup, type Mount } from '@cyrano/compute-image'
import { importData } from '@cyrano/server-image'

const repo = fileURLToPath(new URL('..', import.meta.url))
const project = 'cyrano-verify-server'
const dataVolume = 'cyrano-verify-server-data'
const cacheVolume = 'cyrano-verify-server-cache'
const port = 3401
const base = `http://127.0.0.1:${port}`
const work = mkdtempSync(join(tmpdir(), 'cyrano-server-verify-'))

let failures = 0
const check = (ok: boolean, text: string) => {
  console.log(`${ok ? '通过' : '失败'}：${text}`)
  if (!ok) failures++
}
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' })
const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '-p', project, '-f', join(repo, 'compose.yaml'), '-f', join(work, 'override.yaml'), ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, text, body: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null }
}

async function waitFor(what: string, test: () => Promise<boolean>, ms = 90_000) {
  const deadline = Date.now() + ms
  for (;;) {
    try {
      if (await test()) return
    } catch {
      // 还没起来。
    }
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

// 覆盖文件：端口、卷名换成验证专用的；计算容器换成开发用的镜像和挂载，显卡改成挂设备文件。
function writeOverride() {
  const mounts = JSON.parse(readFileSync(join(cacheLayout().stage, 'mounts.json'), 'utf8')) as Mount[]
  const gpu = gpuSetup()
  const lines = [
    'services:',
    '  server:',
    '    image: cyrano-server:latest',
    '    ports: !override',
    `      - "127.0.0.1:${port}:3000"`,
    '  compute:',
    '    image: cyrano-compute:dev',
    '    deploy: !reset null',
    '    devices:',
    ...gpu.devices.map((device) => `      - ${device}`),
    '    volumes:',
    '      - cyrano-compute-cache:/var/cyrano/cache',
    ...[...mounts, ...gpu.mounts].map((mount) => `      - ${mount.host}:${mount.container}:ro`),
    'volumes:',
    '  cyrano-data:',
    `    name: ${dataVolume}`,
    '  cyrano-compute-cache:',
    `    name: ${cacheVolume}`,
  ]
  writeFileSync(join(work, 'override.yaml'), `${lines.join('\n')}\n`)
}

// 用宿主代码做出一份旧 data 目录：数据库里有一个角色，插件配置里有一项开关。
async function makeOldData(dir: string) {
  const host = await createHost({
    rootDir: dir,
    dataDir: join(dir, 'data'),
    port: 0,
    webDist: null,
    quiet: true,
    definitions: createBuiltinPlugins({ environmentCheck: createReadyCheck(), compute: { url: 'http://127.0.0.1:1' } }),
  })
  try {
    const created = await fetch(`${host.url}/api/characters`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '一色', language: 'ja' }),
    })
    if (created.status !== 201) throw new Error(`建旧数据失败：${created.status} ${await created.text()}`)
    await fetch(`${host.url}/api/plugins/demo`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) })
  } finally {
    await host.close()
  }
  return join(dir, 'data')
}

function cleanup() {
  try {
    compose('down', '-v')
  } catch {
    // 没起过。
  }
  for (const volume of [dataVolume, cacheVolume]) {
    try {
      docker('volume', 'rm', '-f', volume)
    } catch {
      // 没有就算了。
    }
  }
  rmSync(work, { recursive: true, force: true })
}

try {
  writeOverride()
  cleanup()
  mkdirSync(work, { recursive: true })
  writeOverride()

  console.log('一、旧 data 目录导入命名卷')
  const oldData = await makeOldData(join(work, 'old'))
  const imported = await importData({ oldDir: oldData, volume: dataVolume, log: (message) => console.log(`  ${message}`) })
  check(imported.integrity === 'ok', `导入后数据库完整（${imported.tables} 张表）`)

  console.log('二、compose up')
  compose('up', '-d')
  await waitFor('服务器容器健康', async () => docker('inspect', '-f', '{{.State.Health.Status}}', `${project}-server-1`).trim() === 'healthy')
  check(true, '服务器容器健康检查通过')

  console.log('三、从浏览器那一侧看')
  const page = await fetch(`${base}/`)
  const html = await page.text()
  check(page.status === 200 && html.includes('<div id="root">'), '首页能打开，是前端页面')
  const bootstrap = await api('GET', '/api/bootstrap')
  check(bootstrap.status === 200 && bootstrap.body.plugins.includes('environment'), `接口可用，已装载界面的插件：${bootstrap.body.plugins.join('、')}`)
  check(bootstrap.body.plugins.includes('demo'), '旧 data 里的插件开关（demo 开着）导进来了')
  const speakers = await api('GET', '/api/characters')
  check(speakers.status === 200 && speakers.body.some((item: { name: string }) => item.name === '一色'), '旧 data 里的角色“一色”在新容器里能读到')

  console.log('四、容器之间')
  await waitFor('环境就绪', async () => (await api('GET', '/api/environment')).body.status === 'ready')
  const environment = await api('GET', '/api/environment')
  check(environment.body.status === 'ready' && environment.body.steps[0].status === 'done', '服务器容器经计算端连上计算容器，GSV 环境可用，环境就绪')
  const ports = docker('port', `${project}-server-1`).trim()
  check(ports.includes('127.0.0.1:3401'), `服务器容器只开在本机地址：${ports.replaceAll('\n', '；')}`)
  const computePorts = docker('port', `${project}-compute-1`).trim()
  check(computePorts === '', '计算容器不对宿主开放端口')

  console.log('五、计算容器不挂用户数据')
  const mounts = checkMounts(`${project}-compute-1`)
  check(mounts.ok, `计算容器的挂载合规（${mounts.mounts.length} 项，用户数据卷不在里面）`)
  check(!mounts.mounts.some((mount) => mount.source === dataVolume), '计算容器没有挂用户数据卷')

  console.log('六、在容器里看')
  check(docker('exec', `${project}-server-1`, 'id', '-u').trim() === '1000', '服务器容器用普通用户（uid 1000）跑')
  check(docker('exec', `${project}-server-1`, 'ffmpeg', '-version').startsWith('ffmpeg version'), '服务器容器里有宿主用的 ffmpeg')
  check(docker('exec', `${project}-server-1`, 'sh', '-c', 'ls /data').includes('cyrano.sqlite'), '用户数据在 /data 卷里')

  console.log('七、重启后数据还在')
  compose('restart', 'server')
  await waitFor('服务器容器重启后健康', async () => docker('inspect', '-f', '{{.State.Health.Status}}', `${project}-server-1`).trim() === 'healthy')
  await waitFor('重启后读到角色', async () => (await api('GET', '/api/characters')).body.some((item: { name: string }) => item.name === '一色'))
  check(true, '服务器容器重启后，数据库里的角色还在')
  compose('down')
  compose('up', '-d')
  await waitFor('down 再 up 后读到角色', async () => (await api('GET', '/api/characters')).body.some((item: { name: string }) => item.name === '一色'))
  check(true, 'down 再 up（容器删掉重建）后，命名卷里的数据还在')
} finally {
  cleanup()
}
if (failures) {
  console.log(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
