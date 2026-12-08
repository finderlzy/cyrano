// 模型下载：多来源回退、校验失败换来源、断点续传、并发只下一次、zip 包里取单个文件、离线包导出导入。
// 来源是本机起的假服务器，文件都是几个字节，不碰网络。
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { candidatesFor, ModelDownloadError, ModelStore, parseRef, type ModelSpec, type ModelStoreOptions } from '../../src/models'

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

let dir: string
let server: Server
let base: string
// 假服务器：路径 -> 内容；没有的就 404。requests 记下每次请求的路径和 Range。
let routes: Map<string, Buffer | number>
let requests: Array<{ path: string; range: string | undefined }>
// 按范围取时回的状态码；ModelScope 的小文件回 200，只在 Content-Range 里说明是哪一段。
let rangeStatus: number
// 测速用：路径 -> 回应前等多少毫秒；不认范围请求的路径（一律回 200 整个文件）。
let delays: Map<string, number>
let noRange: Set<string>

async function handle(req: IncomingMessage, res: ServerResponse) {
  const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname)
  const range = req.headers.range
  requests.push({ path, range })
  const entry = routes.get(path)
  const delay = delays.get(path)
  if (delay) await new Promise((done) => setTimeout(done, delay))
  if (entry === undefined) return void res.writeHead(404).end()
  if (typeof entry === 'number') return void res.writeHead(entry).end()
  const total = entry.length
  if (!range || noRange.has(path)) return void res.writeHead(200, { 'content-length': total }).end(entry)
  const match = /bytes=(\d*)-(\d*)/.exec(range)!
  let start: number
  let end: number
  if (match[1] === '') {
    start = Math.max(0, total - Number(match[2]))
    end = total - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
  }
  res.writeHead(rangeStatus, { 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': end - start + 1 })
  res.end(entry.subarray(start, end + 1))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-models-'))
  routes = new Map()
  requests = []
  rangeStatus = 206
  delays = new Map()
  noRange = new Set()
  server = createServer(handle)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const A = Buffer.from('AAAAAAAAAA')
const B = Buffer.from('BBBBBBBBBBBBBBBBBBBB')

function spec(extra: Partial<ModelSpec> = {}): ModelSpec {
  return {
    title: '测试模型',
    path: 'models/test',
    sources: [
      { site: 'modelscope', repo: 'o/r' },
      { site: 'huggingface', repo: 'o/r' },
    ],
    groups: { first: ['a.bin'], second: ['sub'] },
    files: [
      { path: 'a.bin', size: A.length, sha256: sha(A) },
      { path: 'sub/b.bin', size: B.length, sha256: sha(B) },
    ],
    ...extra,
  }
}

const endpoints = () => ({ modelscope: `${base}/ms`, hfMirror: `${base}/mirror`, huggingface: `${base}/hf` })

function store(models: ModelSpec = spec(), cache = join(dir, 'cache'), root = join(dir, 'root'), extra: Partial<ModelStoreOptions> = {}) {
  mkdirSync(root, { recursive: true })
  return new ModelStore({
    cacheDir: cache,
    environments: { gsv: { root, models: { test: models } } },
    endpoints: endpoints(),
    retryDelayMs: 0,
    logIntervalMs: 0,
    ...extra,
  })
}

// 测速用的选项：阈值压到 1 字节，计时只取 4 字节，超时由各用例定。
const speedOptions = (timeout = 5000): Partial<ModelStoreOptions> => ({ speedTestMinBytes: 1, speedTestBytes: 4, speedTestTimeoutMs: timeout })

const msPath = (file: string) => `/ms/models/o/r/resolve/master/${file}`
const mirrorPath = (file: string) => `/mirror/o/r/resolve/main/${file}`
const hfPath = (file: string) => `/hf/o/r/resolve/main/${file}`
const cached = (...path: string[]) => join(dir, 'cache', 'models', 'gsv', 'test', ...path)

describe('测速', () => {
  const one = () => spec({ files: [{ path: 'a.bin', size: A.length, sha256: sha(A) }] })
  const speedRequests = () => requests.filter((item) => item.range === 'bytes=0-3')
  const line = (lines: string[]) => lines.find((item) => item.startsWith('测速'))!

  it('按用时排：最快的先试，日志写一行测速结果，计时请求只取开头', async () => {
    routes.set(msPath('a.bin'), A)
    routes.set(mirrorPath('a.bin'), A)
    routes.set(hfPath('a.bin'), A)
    delays.set(msPath('a.bin'), 600)
    delays.set(hfPath('a.bin'), 200)
    const lines: string[] = []
    await store(one(), undefined, undefined, speedOptions()).ensure(['gsv/test'], { onLine: (item) => lines.push(item) })
    expect(line(lines)).toMatch(/^测速 gsv\/test\/a\.bin：.*→ 先用 hf-mirror$/)
    expect(lines.find((item) => item.startsWith('下载'))).toContain('来源 hf-mirror')
    expect(speedRequests().length).toBe(3)
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })

  it('不认范围请求的来源排最后，不参加测速', async () => {
    routes.set(msPath('a.bin'), A)
    routes.set(mirrorPath('a.bin'), A)
    routes.set(hfPath('a.bin'), A)
    noRange.add(mirrorPath('a.bin'))
    delays.set(msPath('a.bin'), 300)
    const lines: string[] = []
    await store(one(), undefined, undefined, speedOptions()).ensure(['gsv/test'], { onLine: (item) => lines.push(item) })
    expect(line(lines)).toMatch(/hf-mirror 不测（不支持断点续传）/)
    expect(line(lines)).toMatch(/→ 先用 huggingface$/)
    expect(lines.find((item) => item.startsWith('下载'))).toContain('来源 huggingface')
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })

  it('超时的排在快的后面，但仍然可用', async () => {
    routes.set(msPath('a.bin'), A)
    routes.set(mirrorPath('a.bin'), A)
    delays.set(msPath('a.bin'), 600)
    const lines: string[] = []
    await store(one(), undefined, undefined, speedOptions(150)).ensure(['gsv/test'], { onLine: (item) => lines.push(item) })
    expect(line(lines)).toMatch(/ModelScope 超时/)
    expect(line(lines)).toMatch(/→ 先用 hf-mirror$/)
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })

  it('全部测不出快的时保持原顺序，超时的来源仍能下完', async () => {
    routes.set(msPath('a.bin'), A)
    delays.set(msPath('a.bin'), 600)
    const lines: string[] = []
    await store(one(), undefined, undefined, speedOptions(150)).ensure(['gsv/test'], { onLine: (item) => lines.push(item) })
    expect(line(lines)).toMatch(/→ 没有测出快的，按原顺序$/)
    expect(lines.find((item) => item.startsWith('下载'))).toContain('来源 ModelScope')
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })

  it('小文件（不到 50 MB）不测速，也不写测速日志', async () => {
    routes.set(msPath('a.bin'), A)
    const lines: string[] = []
    await store(one()).ensure(['gsv/test'], { onLine: (item) => lines.push(item) })
    expect(requests.some((item) => item.range === 'bytes=0-2097151')).toBe(false)
    expect(lines.some((item) => item.startsWith('测速'))).toBe(false)
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })
})

describe('来源地址', () => {
  it('ModelScope 一处，huggingface 展开成 hf-mirror 和 huggingface.co，顺序按清单里的来源', () => {
    const candidates = candidatesFor(spec(), spec().files[1]!)
    expect(candidates.map((item) => item.label)).toEqual(['ModelScope', 'hf-mirror', 'huggingface'])
    expect(candidates[0]!.url).toBe('https://www.modelscope.cn/models/o/r/resolve/master/sub/b.bin')
    expect(candidates[1]!.url).toBe('https://hf-mirror.com/o/r/resolve/main/sub/b.bin')
    expect(candidates[2]!.url).toBe('https://huggingface.co/o/r/resolve/main/sub/b.bin')
  })

  it('前缀接在仓库内路径前；目录对应仓库的来源按第一级目录选仓库，目录不在表里就不适用；zip 来源给出包里的文件名', () => {
    const model = spec({
      sources: [
        { site: 'modelscope', repo: 'o/r', prefix: 'assets/' },
        { site: 'modelscope', repos: { sub: 'iic/sub-repo' } },
        { site: 'huggingface', repo: 'x/pack', archive: 'all.zip', prefix: 'inner/' },
      ],
    })
    const urls = candidatesFor(model, model.files[1]!)
    expect(urls[0]!.url).toContain('/o/r/resolve/master/assets/sub/b.bin')
    expect(urls[1]!.url).toContain('/iic/sub-repo/resolve/master/b.bin')
    expect(urls[2]).toMatchObject({ member: 'inner/sub/b.bin' })
    expect(urls[2]!.url).toContain('/x/pack/resolve/main/all.zip')
    // 第一级目录不在表里（a.bin 没有目录）：第二处来源不适用。
    expect(candidatesFor(model, model.files[0]!).some((item) => item.url.includes('sub-repo'))).toBe(false)
  })

  it('引用：环境/模型，可以带组', () => {
    expect(parseRef('gsv/pretrained')).toEqual({ env: 'gsv', name: 'pretrained' })
    expect(parseRef('clean/uvr5#separate')).toEqual({ env: 'clean', name: 'uvr5', group: 'separate' })
    expect(() => parseRef('乱写')).toThrow()
  })
})

describe('下载', () => {
  it('第一处没有就换下一处：ModelScope 404 后从 hf-mirror 下，校验通过才放进缓存；文件按清单里的位置放', async () => {
    routes.set(mirrorPath('a.bin'), A)
    routes.set(mirrorPath('sub/b.bin'), B)
    const lines: string[] = []
    await store().ensure(['gsv/test'], { onLine: (line) => lines.push(line) })
    expect(readFileSync(cached('a.bin'))).toEqual(A)
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
    expect(existsSync(cached('a.bin.part'))).toBe(false)
    expect(requests.some((item) => item.path === msPath('a.bin'))).toBe(true)
    expect(lines.join('\n')).toMatch(/ModelScope 失败：HTTP 404/)
    expect(lines.join('\n')).toMatch(/gsv\/test\/a\.bin 下载完成/)
  })

  it('下完大小或校验值不对：丢掉，换下一处重下', async () => {
    routes.set(msPath('a.bin'), Buffer.from('AAAAAAAAAB'))
    routes.set(mirrorPath('a.bin'), Buffer.from('short'))
    routes.set(hfPath('a.bin'), A)
    await store().ensure(['gsv/test#first'])
    expect(readFileSync(cached('a.bin'))).toEqual(A)
    expect(requests.filter((item) => item.path === msPath('a.bin'))).toHaveLength(1)
    expect(requests.filter((item) => item.path === hfPath('a.bin'))).toHaveLength(1)
  })

  it('连不上、服务器出错也换下一处；同一处出错会重试一次', async () => {
    routes.set(msPath('a.bin'), 500)
    routes.set(mirrorPath('a.bin'), A)
    await store().ensure(['gsv/test#first'])
    expect(requests.filter((item) => item.path === msPath('a.bin'))).toHaveLength(2)
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })

  it('所有来源都不行：抛错并说明每一处的原因，缓存里不留半截文件', async () => {
    routes.set(msPath('a.bin'), Buffer.from('xxxxxxxxxx'))
    const error = (await store().ensure(['gsv/test#first']).catch((e: unknown) => e)) as ModelDownloadError
    expect(error).toBeInstanceOf(ModelDownloadError)
    expect(error.message).toMatch(/gsv\/test\/a\.bin.*ModelScope：校验值不对.*hf-mirror：HTTP 404.*huggingface：HTTP 404/s)
    expect(existsSync(cached('a.bin'))).toBe(false)
    expect(existsSync(cached('a.bin.part'))).toBe(false)
  })

  it('断点续传：有下了一半的临时文件就从那里接着下（Range），只取剩下的字节；日志里写明是接着下', async () => {
    routes.set(msPath('sub/b.bin'), B)
    mkdirSync(cached('sub'), { recursive: true })
    writeFileSync(cached('sub', 'b.bin.part'), B.subarray(0, 8))
    const lines: string[] = []
    await store().ensure(['gsv/test#second'], { onLine: (line) => lines.push(line) })
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
    expect(requests.find((item) => item.path === msPath('sub/b.bin'))!.range).toBe('bytes=8-')
    expect(lines.join('\n')).toMatch(/从已有的 .*接着下/)
  })

  it('来源按范围取时状态码回 200、只在 Content-Range 里说明是哪一段（ModelScope 的小文件）：照样接着下，不当成整个文件', async () => {
    rangeStatus = 200
    routes.set(msPath('sub/b.bin'), B)
    mkdirSync(cached('sub'), { recursive: true })
    writeFileSync(cached('sub', 'b.bin.part'), B.subarray(0, 8))
    await store().ensure(['gsv/test#second'])
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
  })

  it('续传的内容拼出来校验不对：丢掉临时文件，换下一处从头下', async () => {
    routes.set(msPath('sub/b.bin'), B)
    routes.set(mirrorPath('sub/b.bin'), B)
    mkdirSync(cached('sub'), { recursive: true })
    writeFileSync(cached('sub', 'b.bin.part'), 'XXXXXXXX')
    await store().ensure(['gsv/test#second'])
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
    expect(requests.find((item) => item.path === mirrorPath('sub/b.bin'))!.range).toBeUndefined()
  })

  it('同一个文件几个任务同时要，只下一次，其余的等它并看到进度', async () => {
    routes.set(msPath('a.bin'), A)
    const s = store()
    const first: string[] = []
    const second: string[] = []
    await Promise.all([s.ensure(['gsv/test#first'], { onLine: (line) => first.push(line) }), s.ensure(['gsv/test#first'], { onLine: (line) => second.push(line) })])
    expect(requests.filter((item) => item.path === msPath('a.bin'))).toHaveLength(1)
    expect(second.join('\n')).toMatch(/等它下完/)
    expect(second.join('\n')).toMatch(/下载完成/)
  })

  it('按组只下要用的文件，其余不碰', async () => {
    routes.set(msPath('a.bin'), A)
    routes.set(msPath('sub/b.bin'), B)
    await store().ensure(['gsv/test#second'])
    expect(existsSync(cached('sub', 'b.bin'))).toBe(true)
    expect(existsSync(cached('a.bin'))).toBe(false)
    expect(requests.some((item) => item.path === msPath('a.bin'))).toBe(false)
    await expect(store().ensure(['gsv/test#没有这一组'])).rejects.toThrow(/没有这一组/)
    await expect(store().ensure(['gsv/没有这个模型'])).rejects.toThrow(/没有这个模型/)
  })

  it('已经在缓存里，或开发时挂在环境根目录里的，不再下', async () => {
    mkdirSync(join(dir, 'root', 'models', 'test'), { recursive: true })
    writeFileSync(join(dir, 'root', 'models', 'test', 'a.bin'), A)
    mkdirSync(cached('sub'), { recursive: true })
    writeFileSync(cached('sub', 'b.bin'), B)
    const s = store()
    await s.ensure(['gsv/test'])
    expect(requests).toHaveLength(0)
    expect(s.status()[0]!.files.map((file) => file.present)).toEqual([true, true])
  })

  it('状态：每个文件在不在、有哪些组', async () => {
    routes.set(msPath('a.bin'), A)
    const s = store()
    await s.ensure(['gsv/test#first'])
    expect(s.status()).toEqual([
      {
        ref: 'gsv/test',
        environment: 'gsv',
        name: 'test',
        title: '测试模型',
        files: [
          { path: 'a.bin', size: A.length, present: true },
          { path: 'sub/b.bin', size: B.length, present: false },
        ],
        groups: ['first', 'second'],
      },
    ])
  })
})

// 拼一个只有一个文件的 zip（压缩方式 8）：本地文件头、数据、中央目录、结尾记录。
function zipWith(name: string, content: Buffer, junk = Buffer.from('前面还有别的内容'.repeat(5))): Buffer {
  const data = deflateRawSync(content)
  const nameBytes = Buffer.from(name)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(content.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(content.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt32LE(junk.length, 42)
  const offset = junk.length + local.length + nameBytes.length + data.length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + nameBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([junk, local, nameBytes, data, central, nameBytes, end])
}

describe('zip 包里的文件', () => {
  it('只按范围取包里要的那个文件并解压，不下整个包', async () => {
    const model = spec({ sources: [{ site: 'modelscope', repo: 'o/pack', archive: 'all.zip', prefix: 'inner/' }] })
    routes.set('/ms/models/o/pack/resolve/master/all.zip', zipWith('inner/a.bin', A))
    await store(model).ensure(['gsv/test#first'])
    expect(readFileSync(cached('a.bin'))).toEqual(A)
    expect(requests.every((item) => item.range !== undefined)).toBe(true)
  })

  it('包里没有这个文件，就换下一处来源', async () => {
    const model = spec({
      sources: [
        { site: 'modelscope', repo: 'o/pack', archive: 'all.zip', prefix: 'inner/' },
        { site: 'huggingface', repo: 'o/r' },
      ],
    })
    routes.set('/ms/models/o/pack/resolve/master/all.zip', zipWith('inner/别的.bin', A))
    routes.set(mirrorPath('a.bin'), A)
    await store(model).ensure(['gsv/test#first'])
    expect(readFileSync(cached('a.bin'))).toEqual(A)
  })

  it('包这边取到一半断了，不清掉前一个来源下了一半的临时文件：之后照样从那里接着下', async () => {
    const model = spec({
      sources: [
        { site: 'modelscope', repo: 'o/r' },
        { site: 'modelscope', repo: 'o/pack', archive: 'all.zip' },
      ],
    })
    const zip = zipWith('sub/b.bin', B)
    const pack = '/ms/models/o/pack/resolve/master/all.zip'
    mkdirSync(cached('sub'), { recursive: true })
    writeFileSync(cached('sub', 'b.bin.part'), B.subarray(0, 8))
    // 直连这次 503；包的目录和文件头取得到，数据那一段开始传了、传两个字节就断：两处都失败。
    routes.set(msPath('sub/b.bin'), 503)
    routes.set(pack, zip)
    server.removeAllListeners('request')
    server.on('request', (req, res) => {
      const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')
      const start = Number(range?.[1])
      const end = Number(range?.[2])
      if (req.url?.endsWith('all.zip') && range && end - start + 1 !== 30) {
        requests.push({ path: pack, range: req.headers.range })
        res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${zip.length}`, 'content-length': end - start + 1 })
        res.write(zip.subarray(start, start + 2))
        return void setTimeout(() => res.destroy(), 20)
      }
      handle(req, res)
    })
    await expect(store(model).ensure(['gsv/test#second'])).rejects.toThrow(ModelDownloadError)
    expect(readFileSync(cached('sub', 'b.bin.part'))).toEqual(B.subarray(0, 8))
    expect(existsSync(cached('sub', 'b.bin.part.member'))).toBe(false)

    // 直连恢复：只取剩下的字节。
    routes.set(msPath('sub/b.bin'), B)
    requests = []
    await store(model).ensure(['gsv/test#second'])
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
    expect(requests.find((item) => item.path === msPath('sub/b.bin'))!.range).toBe('bytes=8-')
  })
})

describe('环境根目录里的链接', () => {
  it('脚本要的位置建成指向缓存的符号链接；那个位置已经有真东西（开发时挂进来的）就不动', async () => {
    const s = store()
    await s.link()
    expect(readlinkSync(join(dir, 'root', 'models', 'test'))).toBe(join(dir, 'cache', 'models', 'gsv', 'test'))
    expect(lstatSync(join(dir, 'cache', 'models', 'gsv', 'test')).isDirectory()).toBe(true)
    await s.link()
    expect(readlinkSync(join(dir, 'root', 'models', 'test'))).toBe(join(dir, 'cache', 'models', 'gsv', 'test'))

    const mounted = store(spec({ path: 'mounted' }), join(dir, 'cache2'))
    mkdirSync(join(dir, 'root', 'mounted'), { recursive: true })
    await mounted.link()
    expect(lstatSync(join(dir, 'root', 'mounted')).isSymbolicLink()).toBe(false)
  })

  it('单个文件的模型：链接指向缓存里的那个文件', async () => {
    const one = spec({ path: 'assets/one.pt', file: true, files: [{ path: 'one.pt', size: A.length, sha256: sha(A) }], groups: undefined })
    await store(one).link()
    expect(readlinkSync(join(dir, 'root', 'assets', 'one.pt'))).toBe(join(dir, 'cache', 'models', 'gsv', 'test', 'one.pt'))
  })
})

describe('离线包', () => {
  it('导出已下好的模型，导进另一个空缓存后可用；导入逐个核对，不对的拒绝', async () => {
    routes.set(msPath('a.bin'), A)
    routes.set(msPath('sub/b.bin'), B)
    const from = store()
    await from.ensure(['gsv/test'])
    const pack = join(dir, 'out', 'models.tar')
    expect(await from.exportPack(pack)).toBe(2)

    const target = store(spec(), join(dir, 'cache-b'))
    const result = await target.importPack(pack)
    expect(result.imported.sort()).toEqual(['gsv/test/a.bin', 'gsv/test/sub/b.bin'])
    expect(result.rejected).toEqual([])
    expect(readFileSync(join(dir, 'cache-b', 'models', 'gsv', 'test', 'sub', 'b.bin'))).toEqual(B)
    expect(target.status()[0]!.files.every((file) => file.present)).toBe(true)
    // 再导一遍：都已有，跳过。
    expect((await target.importPack(pack)).skipped).toHaveLength(2)
    // 导入不留临时目录。
    expect(existsSync(join(dir, 'cache-b')) && (await import('node:fs')).readdirSync(join(dir, 'cache-b')).filter((name) => name.startsWith('.import'))).toEqual([])
  })

  it('包里被改过的文件（大小对、内容不对）拒绝导入，别的照常导', async () => {
    routes.set(msPath('a.bin'), A)
    routes.set(msPath('sub/b.bin'), B)
    const from = store()
    await from.ensure(['gsv/test'])
    writeFileSync(cached('a.bin'), 'AAAAAAAAAX')
    const pack = join(dir, 'bad.tar')
    await from.exportPack(pack)
    const target = store(spec(), join(dir, 'cache-c'))
    const result = await target.importPack(pack)
    expect(result.rejected).toEqual(['gsv/test/a.bin'])
    expect(result.imported).toEqual(['gsv/test/sub/b.bin'])
    expect(existsSync(join(dir, 'cache-c', 'models', 'gsv', 'test', 'a.bin'))).toBe(false)
  })

  it('什么都没下好时导出报错', async () => {
    await expect(store().exportPack(join(dir, 'empty.tar'))).rejects.toThrow(/没有东西可打包/)
  })
})

describe('预置缓存（只读，主缓存没有的文件从这里用）', () => {
  const seedDirOf = (seed: string) => join(seed, 'models', 'gsv', 'test')

  // 预置缓存里的快照：相对路径、是不是链接、内容。
  function snapshot(seed: string) {
    return readdirSync(seed, { recursive: true }).map((path) => {
      const full = join(seed, String(path))
      const info = lstatSync(full)
      return { path: String(path), link: info.isSymbolicLink(), content: info.isFile() ? readFileSync(full).toString('hex') : null }
    })
  }

  function seeded(seed: string, models: ModelSpec = spec()) {
    mkdirSync(join(dir, 'root'), { recursive: true })
    return new ModelStore({
      cacheDir: join(dir, 'cache'),
      seedDir: seed,
      environments: { gsv: { root: join(dir, 'root'), models: { test: models } } },
      endpoints: endpoints(),
      retryDelayMs: 0,
      logIntervalMs: 0,
    })
  }

  it('主缓存没有、预置缓存有时能用上：不下载，链接进主缓存，脚本那边照常读到', async () => {
    const seed = join(dir, 'seed')
    mkdirSync(join(seedDirOf(seed), 'sub'), { recursive: true })
    writeFileSync(join(seedDirOf(seed), 'a.bin'), A)
    writeFileSync(join(seedDirOf(seed), 'sub', 'b.bin'), B)
    const s = seeded(seed)
    await s.link()
    expect(s.status()[0]!.files.map((file) => file.present)).toEqual([true, true])
    await s.ensure(['gsv/test'])
    expect(requests).toHaveLength(0)
    expect(readlinkSync(cached('a.bin'))).toBe(join(seedDirOf(seed), 'a.bin'))
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
    expect(readFileSync(join(dir, 'root', 'models', 'test', 'a.bin'))).toEqual(A)
  })

  it('预置缓存不会被写：快照前后一样，缺的文件下到主缓存，不往预置目录里放东西', async () => {
    const seed = join(dir, 'seed')
    mkdirSync(seedDirOf(seed), { recursive: true })
    writeFileSync(join(seedDirOf(seed), 'a.bin'), A)
    const before = snapshot(seed)
    routes.set(msPath('sub/b.bin'), B)
    const s = seeded(seed)
    await s.link()
    await s.ensure(['gsv/test'])
    expect(requests.map((request) => request.path)).toEqual([msPath('sub/b.bin')])
    expect(snapshot(seed)).toEqual(before)
    expect(lstatSync(cached('sub', 'b.bin')).isSymbolicLink()).toBe(false)
    expect(readFileSync(cached('sub', 'b.bin'))).toEqual(B)
  })

  it('预置缓存里大小不对的文件不用，照常下载到主缓存', async () => {
    const seed = join(dir, 'seed')
    mkdirSync(seedDirOf(seed), { recursive: true })
    writeFileSync(join(seedDirOf(seed), 'a.bin'), 'AAA')
    routes.set(msPath('a.bin'), A)
    routes.set(msPath('sub/b.bin'), B)
    const s = seeded(seed)
    await s.link()
    expect(s.status()[0]!.files[0]!.present).toBe(false)
    await s.ensure(['gsv/test'])
    expect(readFileSync(cached('a.bin'))).toEqual(A)
    expect(lstatSync(cached('a.bin')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(seedDirOf(seed), 'a.bin'))).toEqual(Buffer.from('AAA'))
  })

  it('预置缓存里的文件导出离线包：包里是真内容而不是链接，导进别处可用', async () => {
    const seed = join(dir, 'seed')
    mkdirSync(join(seedDirOf(seed), 'sub'), { recursive: true })
    writeFileSync(join(seedDirOf(seed), 'a.bin'), A)
    writeFileSync(join(seedDirOf(seed), 'sub', 'b.bin'), B)
    const s = seeded(seed)
    await s.link()
    const pack = join(dir, 'seeded.tar')
    expect(await s.exportPack(pack)).toBe(2)
    const restored = store(spec(), join(dir, 'cache-r'))
    expect((await restored.importPack(pack)).imported).toHaveLength(2)
    expect(readFileSync(join(dir, 'cache-r', 'models', 'gsv', 'test', 'sub', 'b.bin'))).toEqual(B)
    expect(lstatSync(join(dir, 'cache-r', 'models', 'gsv', 'test', 'a.bin')).isSymbolicLink()).toBe(false)
  })
})
