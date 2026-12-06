import { defineConfig, devices } from '@playwright/test'

// 十套互不相干的后端和前端：
// 骨架那套环境直接就绪；环境那套的就绪与否由控制口改，验证页面显示和门禁；
// GSV 适配那套环境直接就绪，运行环境里的 python 换成替身；
// 角色那套同样用替身，另有一个控制口造文件、查磁盘；
// 任务队列那套的宿主跑在单独的进程里，控制口能强杀再重启它；
// 基础推理那套同样用替身，控制口造文件、删参考音频的文件、查推理音频目录；
// 数据集与训练那套的 GSV 和清洗脚本都是替身，控制口造素材、改替身的行为、看替身跑过哪些脚本。
//
// 配音那套的 GSV 是替身，合成出能播放的 WAV，导出用宿主上真的 ffmpeg。
// RVC 那套的 RVC 和切片脚本是替身，变声把输入原样当输出，控制口造素材和模型文件、看计算容器跑过的进程。
// 变声配音那套的识别、RVC、GSV 都是替身，导出用真的 ffmpeg，控制口造视频和模型文件、数变声脚本跑过几次。
//
// 设了 CYRANO_E2E（逗号隔开的套名，例如 task,skeleton）就只起这几套的服务、只跑它们的测试，
// 免得和同时在跑的其他测试抢端口。
const suites = [
  { name: 'skeleton', backend: 'e2e/backend.ts', backendPort: 3100, webPort: 5174 },
  { name: 'environment', backend: 'e2e/environment-backend.ts', backendPort: 3101, webPort: 5175 },
  { name: 'gsv', backend: 'e2e/gsv-backend.ts', backendPort: 3103, webPort: 5176 },
  { name: 'character', backend: 'e2e/character-backend.ts', backendPort: 3105, webPort: 5177 },
  { name: 'task', backend: 'e2e/task-backend.ts', backendPort: 3107, webPort: 5179 },
  { name: 'inference', backend: 'e2e/inference-backend.ts', backendPort: 3109, webPort: 5180 },
  { name: 'training', backend: 'e2e/training-backend.ts', backendPort: 3111, webPort: 5182 },
  { name: 'dubbing', backend: 'e2e/dubbing-backend.ts', backendPort: 3113, webPort: 5183 },
  { name: 'rvc', backend: 'e2e/rvc-backend.ts', backendPort: 3115, webPort: 5184 },
  { name: 'voice', backend: 'e2e/voice-backend.ts', backendPort: 3117, webPort: 5185 },
]
const only = process.env.CYRANO_E2E?.split(',').map((name) => name.trim()).filter(Boolean)
const selected = only?.length ? suites.filter((suite) => only.includes(suite.name)) : suites

// 每套起后端和 vite 两个服务。
type WebServer = { command: string; url: string; reuseExistingServer: false; timeout: number; env?: Record<string, string> }
const webServer = selected.flatMap<WebServer>((suite) => [
  {
    command: `pnpm tsx ${suite.backend}`,
    url: `http://127.0.0.1:${suite.backendPort}/api/bootstrap`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  {
    command: 'pnpm --filter @cyrano/web dev',
    url: `http://127.0.0.1:${suite.webPort}`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      CYRANO_BACKEND_URL: `http://127.0.0.1:${suite.backendPort}`,
      CYRANO_WEB_PORT: String(suite.webPort),
    },
  },
])

export default defineConfig({
  testDir: './e2e/tests',
  // 测试结果（失败时的追踪文件等）也收进统一的测试产物目录。
  outputDir: './.test-output/playwright-results',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
  },
  // 浏览器用系统装的 Chrome（channel: 'chrome'），不用 Playwright 自带的那份，免得另外下载。
  webServer,
  projects: selected.map((suite) => ({
    name: suite.name,
    testMatch: `${suite.name}.spec.ts`,
    use: {
      ...devices['Desktop Chrome'],
      channel: 'chrome',
      baseURL: `http://127.0.0.1:${suite.webPort}`,
    },
  })),
})
