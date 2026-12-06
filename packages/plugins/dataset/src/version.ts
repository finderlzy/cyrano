// 数据集的三段版本号：主.次.补，如 1.1.0。跟着素材走，规则见 docs/api.md 第 5.1 节。

export const INITIAL_VERSION = '1.0.0'

function parse(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) throw new Error(`数据集版本号不合法：${version}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 新增素材：第二段加 1，第三段归零。 */
export function bumpForAdd(version: string): string {
  const [major, minor] = parse(version)
  return `${major}.${minor + 1}.0`
}

/** 删除素材：第三段加 1。 */
export function bumpForRemove(version: string): string {
  const [major, minor, patch] = parse(version)
  return `${major}.${minor}.${patch + 1}`
}

/** 整体更换素材，或删除数据集后建的空数据集：第一段加 1，后两段归零。 */
export function bumpForReplace(version: string): string {
  const [major] = parse(version)
  return `${major + 1}.0.0`
}
