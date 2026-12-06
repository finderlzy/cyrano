// 文稿拆句，对着 docs/api.md 新建配音一节：句末标点和换行断句，空行不成句，标点留在句末。
import { describe, expect, it } from 'vitest'
import { splitScript } from '../../src/split'

describe('文稿按句拆开', () => {
  it('按句末标点拆，标点留在句子末尾', () => {
    expect(splitScript('清晨的雨还没有停。她撑着一把旧伞！你还好吗？')).toEqual([
      '清晨的雨还没有停。',
      '她撑着一把旧伞！',
      '你还好吗？',
    ])
    expect(splitScript('Hello there! How are you? Fine.')).toEqual(['Hello there!', 'How are you?', 'Fine.'])
    expect(splitScript('等一下……好吧')).toEqual(['等一下……', '好吧'])
  })

  it('一串连着的句末标点算一个断点', () => {
    expect(splitScript('真的吗？！太好了!!')).toEqual(['真的吗？！', '太好了!!'])
    expect(splitScript('Well... maybe. Yes')).toEqual(['Well...', 'maybe.', 'Yes'])
  })

  it('换行也断句，不带标点的行单独成句', () => {
    expect(splitScript('第一行没有标点\n第二行有标点。第三句')).toEqual(['第一行没有标点', '第二行有标点。', '第三句'])
    expect(splitScript('一\r\n二\r\n')).toEqual(['一', '二'])
  })

  it('空行和只有空白的行不成句，前后空白去掉', () => {
    expect(splitScript('  你好。  \n\n   \n再见。\n\n')).toEqual(['你好。', '再见。'])
    expect(splitScript('')).toEqual([])
    expect(splitScript('  \n \n')).toEqual([])
  })

  it('英文句号只在后面是空白或结尾时断：小数和缩写里的点不断', () => {
    expect(splitScript('圆周率是 3.14 左右。It costs 3.5 yuan.')).toEqual(['圆周率是 3.14 左右。', 'It costs 3.5 yuan.'])
    expect(splitScript('访问 a.b.com 吧')).toEqual(['访问 a.b.com 吧'])
  })

  it('引号里的句末标点不断，闭引号之后接着的话算同一句', () => {
    expect(splitScript('“还是老样子吗？”他问。她点了点头。')).toEqual(['“还是老样子吗？”他问。', '她点了点头。'])
    expect(splitScript('他说：「好。」然后走了。')).toEqual(['他说：「好。」然后走了。'])
  })

  it('句末标点后紧跟的闭引号和括号留在这一句里', () => {
    expect(splitScript('他说“走吧。”')).toEqual(['他说“走吧。”'])
    expect(splitScript('她笑了。）下一句')).toEqual(['她笑了。）', '下一句'])
  })

  it('引号没配对时，换行把它截断，不会把后面全吞掉', () => {
    expect(splitScript('“没有闭上\n第二行。第三句。')).toEqual(['“没有闭上', '第二行。', '第三句。'])
  })

  it('只有标点的片段丢掉', () => {
    expect(splitScript('……\n你好。\n。。。')).toEqual(['你好。'])
  })
})
