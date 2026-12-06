// 服务器容器的命令行：做镜像、生成没装容器工具包时用的编排覆盖文件、把旧 data 目录导入命名卷。
//
//   pnpm server:build [-- --npm <npm 软件源> --apt <debian 软件源>]   做镜像 cyrano-server:latest（也打上编排文件里的名字）
//   pnpm compose:devices                                              生成 compose.devices.yaml（没装 NVIDIA 容器工具包时用）
//   pnpm data:import -- <旧 data 目录> [--volume cyrano-data] [--force]   把旧 data 目录导入用户数据命名卷
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { composeImage, gpuSetup } from '@cyrano/compute-image'
import { devicesOverride } from './compose'
import { DEFAULT_IMAGE, DEFAULT_VOLUME, importData } from './import'

// pnpm 会把单独的 -- 原样传进来，先去掉，否则后面的参数都被当成位置参数。
const { positionals, values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  allowPositionals: true,
  options: {
    tag: { type: 'string', default: DEFAULT_IMAGE },
    npm: { type: 'string' },
    apt: { type: 'string' },
    volume: { type: 'string', default: DEFAULT_VOLUME },
    image: { type: 'string', default: DEFAULT_IMAGE },
    force: { type: 'boolean', default: false },
  },
})

const repo = fileURLToPath(new URL('../../../', import.meta.url))

function build() {
  // 也打上编排文件里的名字，docker compose up 直接用本机这份。
  const args = ['build', '-f', join(repo, 'packages/server-image/Dockerfile'), '-t', values.tag!, '-t', composeImage('server')]
  if (values.npm) args.push('--build-arg', `NPM_REGISTRY=${values.npm}`)
  if (values.apt) args.push('--build-arg', `APT_MIRROR=${values.apt}`)
  args.push(repo)
  execFileSync('docker', args, { stdio: 'inherit' })
  console.log(`镜像已做好：${values.tag}，也打上了编排文件里的名字 ${composeImage('server')}`)
}

function devices() {
  const file = join(repo, 'compose.devices.yaml')
  writeFileSync(file, devicesOverride(gpuSetup()))
  console.log(`已生成 ${file}\n用法：docker compose -f compose.yaml -f compose.devices.yaml up -d`)
}

async function importCommand() {
  const oldDir = positionals[1]
  if (!oldDir) throw new Error('用法：pnpm data:import -- <旧 data 目录> [--volume cyrano-data] [--force]')
  const result = await importData({ oldDir, volume: values.volume, image: values.image, force: values.force, log: (message) => console.log(message) })
  console.log(`卷 ${result.volume} 已就绪，现在可以 docker compose up -d`)
}

const commands: Record<string, () => unknown> = { build, devices, import: importCommand }
const command = commands[positionals[0] ?? '']
if (!command) {
  console.error(`用法：cli.ts ${Object.keys(commands).join('|')}`)
  process.exit(2)
}
try {
  await command()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
