// 分页的统一规则：页码从 1 开始，每页默认 20 条、最多 100 条。
// 放在共用包里，前后端对“第几页、每页几条”的理解才不会不一致。
export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 100

export interface Pagination {
  page: number
  size: number
}

/** 所有列表接口的返回形状。 */
export interface Paginated<T> {
  items: T[]
  page: number
  size: number
  total: number
}

// 校验只返回成败，不抛错。这个文件前端也用，怎么报错交给调用方决定。
export type PaginationResult =
  | { ok: true; value: Pagination }
  | { ok: false; message: string }

// 只认纯数字。“1.5”“-1”“1e3” 一律无效，不做宽松转换。
function parsePositiveInteger(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

// 没传用默认值，传了但不合法就报错。
// 不悄悄纠正，免得调用方以为拿到的是自己要的那一页。
export function normalizePagination(
  pageRaw?: string | null,
  sizeRaw?: string | null,
): PaginationResult {
  const page = pageRaw === null || pageRaw === undefined || pageRaw === ''
    ? 1
    : parsePositiveInteger(pageRaw)
  if (page === null || page < 1) {
    return { ok: false, message: 'page 必须是不小于 1 的整数' }
  }

  const size = sizeRaw === null || sizeRaw === undefined || sizeRaw === ''
    ? DEFAULT_PAGE_SIZE
    : parsePositiveInteger(sizeRaw)
  if (size === null || size < 1 || size > MAX_PAGE_SIZE) {
    return { ok: false, message: `size 必须是 1 到 ${MAX_PAGE_SIZE} 之间的整数` }
  }

  return { ok: true, value: { page, size } }
}
