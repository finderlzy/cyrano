// 角色页模型表和导入确认里用的显示文字，与界面分开，方便单独测试。

/** 出声方式：变声、TTS、静音；界面上一律用这三个叫法，不出现引擎名。 */
export type VoiceMarkKind = 'conversion' | 'tts' | 'mute'

const voiceMarkLabels: Record<VoiceMarkKind, string> = { conversion: '变声', tts: 'TTS', mute: '静音' }

export function voiceMarkLabel(kind: VoiceMarkKind): string {
  return voiceMarkLabels[kind]
}

/** 文件大小：字节、KB、MB、GB，KB 以上最多一位小数，去掉多余的零。 */
export function formatFileSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return unit === 0 ? `${value} B` : `${Number(value.toFixed(1))} ${units[unit]}`
}

/** 文件多时表头上方的合计：共几个文件、共多大。 */
export function fileTotalText(files: Array<{ size: number }>): string {
  return `共 ${files.length} 个文件、共 ${formatFileSize(files.reduce((sum, file) => sum + file.size, 0))}`
}

const two = (value: number) => String(value).padStart(2, '0')

/** 训练或导入的时间：月-日 时:分，按本地时间。 */
export function formatModelTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
}
