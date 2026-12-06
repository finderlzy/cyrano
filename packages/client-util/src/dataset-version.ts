// 模型和训练记录上“基于哪个数据集版本”的显示文字，几个页面共用。

/**
 * 模型或训练记录基于 basedOn 版本，数据集现在是 current 版本。
 * 版本不同才带上“当前”，提醒用户数据集之后改过、要不要重训由人定；
 * 没有基于的版本（导入的模型）不显示；不知道当前版本（数据集插件关着）只显示基于的版本。
 */
export function datasetVersionNote(basedOn: string | null, current: string | null | undefined): string {
  if (!basedOn) return ''
  if (!current || current === basedOn) return `基于 ${basedOn}`
  return `基于 ${basedOn}，当前 ${current}`
}

/** 数据集之后是不是又改过。 */
export function isDatasetVersionStale(basedOn: string | null, current: string | null | undefined): boolean {
  return !!basedOn && !!current && basedOn !== current
}
