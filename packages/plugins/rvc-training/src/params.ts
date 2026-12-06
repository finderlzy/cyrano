// RVC 训练参数的校验：不认识的参数、类型不对、超出范围分别报错，没给的用默认值。
import {
  ErrorCodes,
  rvcPitchMethods,
  rvcTrainingParamSpecs,
  type RvcPitchMethod,
  type RvcTrainingParams,
} from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'

type Fields = Record<string, unknown>

export function parseParams(value: unknown): RvcTrainingParams {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
    throw AppError.badRequest('params 必须是对象')
  }
  const given = (value ?? {}) as Fields
  const validKeys = [...Object.keys(rvcTrainingParamSpecs), 'pitchMethod']
  for (const key of Object.keys(given)) {
    if (!validKeys.includes(key)) {
      throw new AppError(422, ErrorCodes.unknownParameter, `没有这个训练参数：${key}`, { name: key, known: validKeys })
    }
  }
  const result = {} as RvcTrainingParams
  for (const key of ['epochs', 'batchSize'] as const) {
    const spec = rvcTrainingParamSpecs[key]
    const entry = given[key]
    if (entry === undefined || entry === null) {
      result[key] = spec.default
      continue
    }
    if (typeof entry !== 'number' || !Number.isFinite(entry)) throw AppError.badRequest(`${key} 必须是数字`)
    if (!Number.isInteger(entry) || entry < spec.min || entry > spec.max) {
      throw new AppError(422, ErrorCodes.invalidParameter, `${spec.title}要是 ${spec.min} 到 ${spec.max} 之间的整数`, {
        name: key,
        value: entry,
        min: spec.min,
        max: spec.max,
      })
    }
    result[key] = entry
  }
  const method = given.pitchMethod
  if (method === undefined || method === null) result.pitchMethod = 'rmvpe'
  else if (typeof method !== 'string') throw AppError.badRequest('pitchMethod 必须是字符串')
  else if (!(rvcPitchMethods as readonly string[]).includes(method)) {
    throw new AppError(422, ErrorCodes.invalidParameter, 'pitchMethod 只能是 rmvpe 或 harvest', {
      name: 'pitchMethod',
      value: method,
      allowed: [...rvcPitchMethods],
    })
  } else result.pitchMethod = method as RvcPitchMethod
  return result
}
