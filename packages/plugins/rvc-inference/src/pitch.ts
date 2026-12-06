// 变调参数的校验：整数半音，范围 -24 到 24；不填表示自动。
import { ErrorCodes, rvcPitchShiftRange } from '@cyrano/shared'
import { AppError } from '@cyrano/server-util'

export function parsePitchShift(value: FormDataEntryValue | null): number | null {
  if (value === null || value === '') return null
  const { min, max } = rvcPitchShiftRange
  const shift = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(shift) || shift < min || shift > max) {
    throw new AppError(422, ErrorCodes.invalidParameter, `pitchShift 必须是 ${min} 到 ${max} 的整数`, {
      name: 'pitchShift',
      value,
      min,
      max,
    })
  }
  return shift
}
