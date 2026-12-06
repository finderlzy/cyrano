// 本地轮子目录：构建时由一个只读的小服务提供给 pip，也能按锁定文件把轮子下到这个目录。
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { basename, join } from 'node:path'

export interface WheelServer {
  /** 形如 http://127.0.0.1:端口。 */
  url: string
  port: number
  close(): Promise<void>
}

/** 把目录里的文件（不含子目录）只读地提供出来，首页是链接列表。 */
export async function startWheelServer(dir: string, options: { host?: string; port?: number } = {}): Promise<WheelServer> {
  const server: Server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!)
    const files = readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile())
    if (path === '/') {
      const links = files.map((name) => `<a href="${encodeURIComponent(name)}">${name}</a>`).join('\n')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html><body>\n${links}\n</body></html>\n`)
      return
    }
    // 只认目录里的文件名，不认带路径的。
    const name = path.slice(1)
    if (!files.includes(name) || basename(name) !== name) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': statSync(join(dir, name)).size })
    if (req.method === 'HEAD') res.end()
    else createReadStream(join(dir, name)).pipe(res)
  })
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://${options.host === '0.0.0.0' ? '127.0.0.1' : (options.host ?? '127.0.0.1')}:${port}`,
    port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

export interface PipDownloadOptions {
  dir: string
  /** 锁定文件，当约束用，保证下到的版本和锁定的一致。 */
  constraint: string
  /** 要装的顶层包。 */
  requirements: string
  /** 要从源码编译的包：下源码包，构建镜像时用环境里的编译器编译。 */
  noBinary: string[]
  pypi: string
  torchIndex: string
}

/** 下载轮子的 pip 参数。软件源地址由调用方给：官方地址，或测速选出来的镜像。 */
export function pipDownloadArgs(options: PipDownloadOptions): string[] {
  const args = ['download', '-d', options.dir, '-c', options.constraint, '-r', options.requirements]
  // 锁定文件已经是完整的依赖闭包，不再解析依赖。有轮子的下轮子；没有轮子的（例如 jieba）和要编译的包（noBinary）下源码包，构建镜像时在环境里编译。
  args.push('--no-deps')
  if (options.noBinary.length) args.push(`--no-binary=${options.noBinary.join(',')}`)
  args.push('--index-url', options.pypi, '--find-links', options.torchIndex)
  return args
}
