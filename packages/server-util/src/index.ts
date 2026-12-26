// 后端插件的公共工具：报错、返回、读请求体、校验。
// 统一在这里，所有接口的错误形状和校验口径才一致。
export { pluginAsset } from './assets'
import type { Request, Response } from '@cordisjs/plugin-server'
import {
  ErrorCodes,
  normalizePagination,
  type ErrorBody,
  type Pagination,
} from '@cyrano/shared'

// 业务错误。插件里直接抛，由宿主的中间件统一转成响应。
// 好处：插件不用在每个接口里重复写“出错了怎么返回”。
export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.details = details
  }

  toBody(): ErrorBody {
    return { code: this.code, message: this.message, details: this.details }
  }

  static badRequest(message: string, code: string = ErrorCodes.invalidRequest): AppError {
    return new AppError(400, code, message)
  }

  static notFound(message: string, code: string = ErrorCodes.notFound): AppError {
    return new AppError(404, code, message)
  }

  static conflict(
    message: string,
    code: string,
    details: Record<string, unknown> = {},
  ): AppError {
    return new AppError(409, code, message, details)
  }
}

export function json(res: Response, status: number, body: unknown): void {
  res.status = status
  res.json(body)
}

export function noContent(res: Response): void {
  res.status = 204
}

// 请求体解析失败是调用方的错，返回 400 而不是 500。
export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json()
  } catch {
    throw AppError.badRequest('请求体不是合法的 JSON', ErrorCodes.invalidJson)
  }
}

export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const body = await readJson(req)
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw AppError.badRequest('请求体必须是 JSON 对象')
  }
  return body as Record<string, unknown>
}

// 分页规则在共用包里，这里只负责把“不合法”变成 400。
export function parsePagination(query: URLSearchParams): Pagination {
  const result = normalizePagination(query.get('page'), query.get('size'))
  if (!result.ok) {
    throw new AppError(400, ErrorCodes.invalidPagination, result.message)
  }
  return result.value
}

// 必填字符串。全是空白也算没填。
export function requireString(
  body: Record<string, unknown>,
  field: string,
  message = `${field} 不能为空`,
): string {
  const value = body[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw AppError.badRequest(message)
  }
  return value
}

/**
 * 插件自带脚本的输出约定：单独一行“progress 0.42”是进度（0 到 1），其余都是日志。
 * 清洗步骤等长任务的脚本按这个约定打印，调用方用它把每一行分给进度和日志。
 */
export function forwardScriptLine(line: string, target: { progress(fraction: number): void; log(line: string): void }): void {
  const match = /^progress ([\d.]+)$/.exec(line.trim())
  if (match) target.progress(Math.min(1, Number(match[1])))
  else target.log(line)
}
export { currentTask, runInTask, type TaskScope } from './task-scope'
