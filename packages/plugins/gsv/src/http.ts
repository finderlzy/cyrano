// 与 GSV 推理服务通信的最小 HTTP 客户端。
// 请求经计算端转发：计算端在远处（如 Kaggle 的隧道）时地址是 https，所以两种协议都要支持。
// 不经过任何代理设置。
import { request as plainRequest } from 'node:http'
import { request as secureRequest } from 'node:https'

export interface HttpResponse {
  status: number
  contentType: string
  body: Buffer
}

/** 连不上、连接中途断开、超时都算 GSV 没有响应。 */
export class HttpUnreachable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HttpUnreachable'
  }
}

export function httpRequest(
  url: string,
  options: { method?: string; body?: unknown; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body))
    const request = new URL(url).protocol === 'https:' ? secureRequest : plainRequest
    const req = request(
      url,
      {
        method: options.method ?? 'GET',
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          // 计算端设了口令时要带上；口令不进错误信息。
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks),
          }),
        )
        res.on('error', (error) => reject(new HttpUnreachable(error.message)))
      },
    )
    req.on('error', (error) => reject(new HttpUnreachable(error.message)))
    if (options.timeoutMs) {
      req.setTimeout(options.timeoutMs, () => req.destroy(new Error(`等了 ${options.timeoutMs} 毫秒没有响应`)))
    }
    req.end(payload)
  })
}

/** 把响应体尽量解析成 JSON，解析不了就给原文。 */
export function parseBody(body: Buffer): unknown {
  const text = body.toString()
  try {
    return JSON.parse(text)
  } catch {
    return text.slice(0, 4000)
  }
}
