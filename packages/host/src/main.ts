// 进程入口。只做两件事：启动宿主，收到退出信号时有序关闭。
import { createHost } from './app'

const host = await createHost()
console.log(`cyrano 已启动：${host.url}`)

// 先关宿主再退出，让插件有机会收尾（比如关数据库连接）。
const shutdown = async () => {
  await host.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
