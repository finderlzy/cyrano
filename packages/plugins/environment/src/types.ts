// 环境检测函数的约定：返回 null 是就绪，返回错误是没就绪（错误里写原因）。
// 默认的检测函数问计算端；测试可以换成别的，让环境随意就绪或没就绪。
import type { Context } from 'cordis'
import type { ErrorBody } from '@cyrano/shared'

export type EnvironmentCheck = (ctx: Context) => Promise<ErrorBody | null>
