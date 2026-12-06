// 文稿拆句：按句末标点和换行断开，空行不成句。
// 句末标点留在句子末尾；引号里的句末标点不断，所以“……吗？”他问。算一句；
// 英文句号后面不是空白或结尾的（3.14、a.b.com）不是句末。
const terminators = new Set(['。', '！', '？', '!', '?', '…', '.'])
const openers = new Set(['“', '‘', '「', '『', '（', '(', '《', '【'])
const closers = new Set(['”', '’', '」', '』', '）', ')', '》', '】'])

/** 句子里至少要有一个字或数字，只剩标点的片段不成句。 */
const hasContent = (text: string) => /[\p{L}\p{N}]/u.test(text)

/** 把一份文稿拆成句子，按先后顺序返回。 */
export function splitScript(text: string): string[] {
  const sentences: string[] = []
  for (const line of text.split(/\r\n|\r|\n/)) {
    // 引号的配对每行重新算，没闭上的引号不会吞到下一行。
    let depth = 0
    let current = ''
    const chars = [...line]
    const flush = () => {
      const sentence = current.trim()
      if (sentence && hasContent(sentence)) sentences.push(sentence)
      current = ''
    }
    for (let index = 0; index < chars.length; index++) {
      const char = chars[index]!
      current += char
      if (openers.has(char)) depth++
      else if (closers.has(char)) depth = Math.max(0, depth - 1)
      if (!terminators.has(char) || depth > 0) continue
      // 英文句号只在后面是空白、结尾或闭引号时才算句末。
      if (char === '.') {
        const next = chars[index + 1]
        if (next !== undefined && !/\s/u.test(next) && !closers.has(next) && next !== '.') continue
      }
      // 一串连着的句末标点，连同紧跟的闭引号、括号一起收进这一句。
      let end = index
      while (chars[end + 1] !== undefined && (terminators.has(chars[end + 1]!) || closers.has(chars[end + 1]!))) {
        end++
        const extra = chars[end]!
        current += extra
        if (closers.has(extra)) depth = Math.max(0, depth - 1)
      }
      index = end
      flush()
    }
    flush()
  }
  return sentences
}
