// 生成两本 Kaggle 笔记本：
//   kaggle/cyrano-compute.ipynb  计算端：起计算端和隧道，挂上"准备模型"的输出就不再下载模型
//   kaggle/cyrano-models.ipynb   准备模型：把全部模型下到 /kaggle/working，跑完存成输出，第一次用时运行一次
// 笔记本要能单独导入 Kaggle，所以把 cyrano_kaggle.py 整个写进第一格（%%writefile），
// 平时只改 .py，改完运行 pnpm kaggle:notebook 重新生成，不手改 .ipynb。
// 计算镜像的版本取 compose.yaml 里的，发布改版本号后重新生成即可。
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const compose = readFileSync(join(here, '..', 'compose.yaml'), 'utf8')
const image = /image:\s*(\S*cyrano-compute:\S+)/.exec(compose)?.[1]
if (!image) throw new Error('compose.yaml 里找不到计算镜像')

let script = readFileSync(join(here, 'cyrano_kaggle.py'), 'utf8')
const pattern = /^IMAGE = os\.environ\.get\('CYRANO_IMAGE', '[^']*'\)$/m
if (!pattern.test(script)) throw new Error('cyrano_kaggle.py 里找不到 IMAGE 那一行')
script = script.replace(pattern, `IMAGE = os.environ.get('CYRANO_IMAGE', '${image}')`)

const computeMarkdown = `# Cyrano 计算端

开始前在右侧或顶部菜单 **Settings** 里：
1. **Accelerator** 选 **GPU T4 x2**（不要选 P100：镜像里的 PyTorch 不支持它）
2. 确认联网开着：菜单里显示 **Turn off internet** 就是开着的；显示 Turn on internet 就点它（要先在账号里验证手机号）

挂上了"准备模型"笔记本的输出（Input 里的 Add Input），就不用每次重新下载模型。

然后点 **Save Version**，让它在后台从上往下运行。到 Logs 里找"计算端地址"那一行，把下面那一整串（包括 # 和后面的口令）粘贴到 Cyrano 设置页的"计算端地址"里。
最后一格会一直运行，计算端就一直在；用完记得在 Kaggle 上停掉这次运行。
这串地址带着口令，不要发给别人，也不要把笔记本和它的运行记录设成公开。`

const modelsMarkdown = `# Cyrano 准备模型

第一次用时运行一次；模型不变就不用再跑。只下载、不用显卡，所以 **Accelerator** 选 **None**，并确认联网开着（同计算端笔记本）。

点 **Save Version**，选 **Save & Run All**，让它从上往下跑完。模型约 5～8 GB，输出上限约 20 GB。
跑完后，这次运行的输出（/kaggle/working 下的 cyrano-cache）就存下来了。

然后到计算端笔记本里在右侧 **Input** 里点 **Add Input**，搜到这个笔记本，把它的输出挂上：计算端启动时会自动用上这些模型，不再每次下载。
中途被停掉的那次运行，输出可能存不下来，要重新跑。`

const cell = (source) => ({ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: lines(source) })
const writeScript = `%%writefile cyrano_kaggle.py\n${script}`
const reload = 'import importlib, cyrano_kaggle as ck\nimportlib.reload(ck)'

const computeCode = [
  writeScript,
  `${reload}\nck.machine()`,
  'ck.pull()',
  'agent = ck.start_agent()',
  'tunnel = ck.start_tunnel()',
  'ck.watch()',
]
const modelsCode = [writeScript, reload, 'ck.pull()', 'ck.prepare_models()']

// .ipynb 里每格的源码按行存，每行带换行符（最后一行除外）。
function lines(text) {
  return text.split('\n').map((line, index, all) => (index < all.length - 1 ? `${line}\n` : line))
}

function notebookOf(markdown, code) {
  return {
    cells: [{ cell_type: 'markdown', metadata: {}, source: lines(markdown) }, ...code.map(cell)],
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, language_info: { name: 'python' } },
    nbformat: 4,
    nbformat_minor: 5,
  }
}

writeFileSync(join(here, 'cyrano-compute.ipynb'), `${JSON.stringify(notebookOf(computeMarkdown, computeCode), null, 1)}\n`)
writeFileSync(join(here, 'cyrano-models.ipynb'), `${JSON.stringify(notebookOf(modelsMarkdown, modelsCode), null, 1)}\n`)
console.log(`已生成 kaggle/cyrano-compute.ipynb 和 kaggle/cyrano-models.ipynb（计算镜像 ${image}）`)
