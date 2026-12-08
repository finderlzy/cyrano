// 计算容器里接收计算任务的程序：按 protocol.ts 的约定，经 HTTP 测。
// 环境里的 python 换成一个转交给 node 的外壳，脚本是 .js 文件，测的是进程、文件和转发本身。
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAgent, type Agent } from '../../src/index'

let root: string
let agent: Agent

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function writeEnvironment(name: string, files: Record<string, string> = {}): { python: string; root: string } {
  const dir = join(root, 'envs', name)
  mkdirSync(join(dir, 'bin'), { recursive: true })
  const python = join(dir, 'bin', 'python')
  // 去掉 -s -u 这类开关，其余交给 node。
  writeFileSync(python, `#!/bin/sh\nwhile [ "\${1#-}" != "$1" ]; do shift; done\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
  chmodSync(python, 0o755)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return { python, root: dir }
}

async function start(options: { idleSweepMs?: number; workspaceTtlMs?: number } = {}) {
  const tool = writeEnvironment('tool', {
    'echo.js': `console.log('argv', JSON.stringify(process.argv.slice(2))); console.log('cwd', process.cwd()); console.log('var', process.env.GREETING ?? '')`,
    'marker.txt': 'here',
    // 常驻进程：在给的端口上监听，回答请求路径，读自己临时目录里的配置。
    'serve.js': `
      const http = require('node:http'); const fs = require('node:fs');
      const port = Number(process.argv[2]); const config = fs.readFileSync(process.argv[3], 'utf8');
      http.createServer((req, res) => {
        let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
          if (req.url === '/slow') return setTimeout(() => res.end('slow done'), 400);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ path: req.url, method: req.method, body, config }));
        });
      }).listen(port, '127.0.0.1', () => console.log('listening'));
    `,
    'crash.js': `console.error('boom'); process.exit(3)`,
  })
  const broken = { python: join(root, 'envs', 'missing', 'bin', 'python'), root: join(root, 'envs', 'missing') }
  agent = await startAgent({
    host: '127.0.0.1',
    port: 0,
    workDir: join(root, 'work'),
    cacheDir: join(root, 'cache'),
    gpu: false,
    idleSweepMs: options.idleSweepMs ?? 50,
    workspaceTtlMs: options.workspaceTtlMs,
    environments: {
      tool: { python: tool.python, root: tool.root, requires: ['marker.txt'], vars: { FROM_ENV: 'yes' }, pythonPath: ['lib'] },
      broken: { python: broken.python, root: broken.root },
      partial: { python: tool.python, root: tool.root, requires: ['nothing-here.bin'] },
    },
  })
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...headers } }
  if (body !== undefined) {
    if (Buffer.isBuffer(body) || typeof body === 'string') init.body = body as never
    else {
      init.body = JSON.stringify(body)
      ;(init.headers as Record<string, string>)['content-type'] = 'application/json'
    }
  }
  const response = await fetch(`${agent.url}${path}`, init)
  const text = await response.text()
  let parsed: any = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    // 文件内容原样返回。
  }
  return { status: response.status, body: parsed, text }
}

async function workspace(): Promise<string> {
  const created = await call('POST', '/workspaces')
  expect(created.status).toBe(201)
  return created.body.id as string
}

async function waitRun(ws: string, run: string) {
  let since = 0
  const lines: string[] = []
  for (;;) {
    const status = await call('GET', `/workspaces/${ws}/runs/${run}?since=${since}&wait=500`)
    expect(status.status).toBe(200)
    lines.push(...status.body.lines)
    since = status.body.next
    if (status.body.status === 'exited') return { ...status.body, lines }
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyrano-agent-'))
})

afterEach(async () => {
  await agent?.close()
  await rm(root, { recursive: true, force: true })
})

describe('状态', () => {
  it('报告各环境是否可用、有没有显卡、能同时跑几个', async () => {
    await start()
    const health = await call('GET', '/health')
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({ version: 1, gpu: false, concurrency: 1, services: [] })
    expect(health.body.environments.tool).toEqual({ available: true, reason: null })
    expect(health.body.environments.broken.available).toBe(false)
    expect(health.body.environments.broken.reason).toContain('python')
    expect(health.body.environments.partial.available).toBe(false)
    expect(health.body.environments.partial.reason).toContain('nothing-here.bin')
  })

  it('不认识的地址返回 404', async () => {
    await start()
    const missing = await call('GET', '/nope')
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('not_found')
  })
})

describe('跑一次脚本', () => {
  it('传入文件、在环境里跑、取回输出，占位符换成计算容器一侧的路径', async () => {
    await start()
    const ws = await workspace()
    const script = `
      const fs = require('node:fs'); const path = require('node:path');
      const [input, output] = process.argv.slice(2);
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, 'upper.txt'), fs.readFileSync(input, 'utf8').toUpperCase());
      console.log('progress 0.5'); console.error('to stderr'); console.log('done', process.env.FROM_ENV, process.env.STEP);
      console.log('pythonpath', process.env.PYTHONPATH);
    `
    expect((await call('PUT', `/workspaces/${ws}/files/code/job.js`, script, { 'x-sha256': sha(script) })).status).toBe(201)
    expect((await call('PUT', `/workspaces/${ws}/files/in/a.txt`, 'hello')).status).toBe(201)

    const run = await call('POST', `/workspaces/${ws}/runs`, {
      environment: 'tool',
      script: { path: 'code/job.js' },
      args: ['{{workspace}}/in/a.txt', '{{workspace}}/out'],
      vars: { STEP: 'one' },
    })
    expect(run.status).toBe(201)
    const result = await waitRun(ws, run.body.id)
    expect(result.code).toBe(0)
    expect(result.lines).toEqual(expect.arrayContaining(['progress 0.5', 'to stderr', 'done yes one']))
    expect(result.stderr).toContain('to stderr')
    expect(result.lines.find((line: string) => line.startsWith('pythonpath'))).toContain(join(root, 'envs', 'tool', 'lib'))

    const listed = await call('GET', `/workspaces/${ws}/files?dir=out`)
    expect(listed.body.files).toEqual([{ path: 'out/upper.txt', size: 5 }])
    const fetched = await call('GET', `/workspaces/${ws}/files/out/upper.txt`)
    expect(fetched.text).toBe('HELLO')
  })

  it('cwd 为 source：工作目录里按相对路径找得到环境自带的文件，写到工作目录的东西落在临时工作目录里，环境本身不动', async () => {
    await start()
    const ws = await workspace()
    const script = `
      const fs = require('node:fs');
      console.log('marker', fs.readFileSync('marker.txt', 'utf8'));
      fs.writeFileSync('scratch.tmp', 'tmp');
      console.log('cwd', process.cwd());
    `
    writeFileSync(join(root, 'envs', 'tool', 'relative.js'), script)
    const run = await call('POST', `/workspaces/${ws}/runs`, {
      environment: 'tool',
      script: { builtin: 'echo.js' },
      args: ['x', '{{source}}/marker.txt'],
      cwd: 'source',
      vars: { GREETING: 'hi' },
    })
    const result = await waitRun(ws, run.body.id)
    expect(result.code).toBe(0)
    expect(result.lines).toContain(`argv ${JSON.stringify(['x', join(root, 'envs', 'tool', 'marker.txt')])}`)
    expect(result.lines).toContain(`cwd ${join(root, 'work', `ws-${ws}`, '.source')}`)
    expect(result.lines).toContain('var hi')

    const relative = await call('POST', `/workspaces/${ws}/runs`, { environment: 'tool', script: { builtin: 'relative.js' }, cwd: 'source' })
    const second = await waitRun(ws, relative.body.id)
    expect(second.lines).toContain('marker here')
    expect(existsSync(join(root, 'envs', 'tool', 'scratch.tmp'))).toBe(false)
    expect(existsSync(join(root, 'work', `ws-${ws}`, '.source', 'scratch.tmp'))).toBe(true)
  })

  it('非零退出给出退出码和标准错误', async () => {
    await start()
    const ws = await workspace()
    const run = await call('POST', `/workspaces/${ws}/runs`, { environment: 'tool', script: { builtin: 'crash.js' } })
    const result = await waitRun(ws, run.body.id)
    expect(result.code).toBe(3)
    expect(result.stderr).toContain('boom')
  })

  it('标了模板的文件把占位符换成工作目录，并记进检查记录', async () => {
    await start()
    const ws = await workspace()
    const text = '{"dir": "{{workspace}}/exp"}'
    const put = await call('PUT', `/workspaces/${ws}/files/config.json`, text, { 'x-template': '1', 'x-sha256': sha(text) })
    expect(put.status).toBe(201)
    const fetched = await call('GET', `/workspaces/${ws}/files/config.json`)
    expect(fetched.body.dir).toBe(join(root, 'work', `ws-${ws}`, 'exp'))
    const audit = await call('GET', '/audit')
    expect(audit.body.entries.some((entry: { kind: string; text?: string }) => entry.kind === 'template' && entry.text?.includes('/exp'))).toBe(true)
  })

  it('摘要对不上的文件不收，返回 400', async () => {
    await start()
    const ws = await workspace()
    const put = await call('PUT', `/workspaces/${ws}/files/a.txt`, 'hello', { 'x-sha256': sha('other') })
    expect(put.status).toBe(400)
    expect(put.body.code).toBe('digest_mismatch')
    expect((await call('GET', `/workspaces/${ws}/files?dir=`)).body.files).toEqual([])
  })

  it('路径不能跑出工作目录', async () => {
    await start()
    const ws = await workspace()
    expect((await call('PUT', `/workspaces/${ws}/files/..%2F..%2Fescape.txt`, 'x')).status).toBe(400)
    const run = await call('POST', `/workspaces/${ws}/runs`, { environment: 'tool', script: { builtin: '../escape.js' } })
    expect(run.status).toBe(400)
    expect(existsSync(join(root, 'escape.txt'))).toBe(false)
  })

  it('环境不可用时不跑，返回 409', async () => {
    await start()
    const ws = await workspace()
    const run = await call('POST', `/workspaces/${ws}/runs`, { environment: 'broken', script: { builtin: 'echo.js' } })
    expect(run.status).toBe(409)
    expect(run.body.code).toBe('environment_unavailable')
    const unknown = await call('POST', `/workspaces/${ws}/runs`, { environment: 'nope', script: { builtin: 'echo.js' } })
    expect(unknown.status).toBe(409)
  })

  it('取消正在跑的脚本，进程整组结束', async () => {
    await start()
    const ws = await workspace()
    const script = `const { spawn } = require('node:child_process'); spawn('sleep', ['30'], { stdio: 'ignore' }); console.log('started'); setInterval(() => {}, 1000)`
    await call('PUT', `/workspaces/${ws}/files/long.js`, script)
    const run = await call('POST', `/workspaces/${ws}/runs`, { environment: 'tool', script: { path: 'long.js' } })
    await sleep(300)
    const cancelled = await call('POST', `/workspaces/${ws}/runs/${run.body.id}/cancel`)
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.status).toBe('exited')
    expect(cancelled.body.code).not.toBe(0)
  })

  it('删除工作目录时停掉里面的进程、删掉文件', async () => {
    await start()
    const ws = await workspace()
    await call('PUT', `/workspaces/${ws}/files/long.js`, 'setInterval(() => {}, 1000)')
    const run = await call('POST', `/workspaces/${ws}/runs`, { environment: 'tool', script: { path: 'long.js' } })
    expect(run.status).toBe(201)
    expect((await call('DELETE', `/workspaces/${ws}`)).status).toBe(204)
    expect(existsSync(join(root, 'work', `ws-${ws}`))).toBe(false)
    expect((await call('GET', `/workspaces/${ws}/files?dir=`)).status).toBe(404)
  })

  it('长时间没人访问的工作目录自动清掉', async () => {
    await start({ workspaceTtlMs: 200, idleSweepMs: 50 })
    const ws = await workspace()
    await call('PUT', `/workspaces/${ws}/files/a.txt`, 'x')
    await sleep(500)
    expect(existsSync(join(root, 'work', `ws-${ws}`))).toBe(false)
  })

  it('上传慢得超过闲置时间，传输中不算闲置，目录不会被清掉', async () => {
    await start({ workspaceTtlMs: 200, idleSweepMs: 50 })
    const ws = await workspace()
    const url = new URL(`${agent.url}/workspaces/${ws}/files/slow.bin`)
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(url, { method: 'PUT', headers: { 'content-length': '6' } }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      req.on('error', reject)
      req.write('abc')
      setTimeout(() => req.end('def'), 700)
    })
    expect(status).toBe(201)
    expect(readFileSync(join(root, 'work', `ws-${ws}`, 'slow.bin'), 'utf8')).toBe('abcdef')
    // 传完后重新开始计时，之后照常会被清掉。
    await sleep(500)
    expect(existsSync(join(root, 'work', `ws-${ws}`))).toBe(false)
  })

  it('长轮询等进度的时候也不算闲置', async () => {
    await start({ workspaceTtlMs: 200, idleSweepMs: 50 })
    const ws = await workspace()
    await call('PUT', `/workspaces/${ws}/files/long.js`, 'setTimeout(() => {}, 1000)')
    const run = await call('POST', `/workspaces/${ws}/runs`, { environment: 'tool', script: { path: 'long.js' } })
    const polled = await call('GET', `/workspaces/${ws}/runs/${run.body.id}?since=0&wait=30000`)
    expect(polled.status).toBe(200)
    expect(existsSync(join(root, 'work', `ws-${ws}`))).toBe(true)
  })

  describe('按块上传', () => {
    const data = Buffer.from('0123456789abcdefghij')
    const chunk = (ws: string, offset: number, body: Buffer | string, headers: Record<string, string> = {}) =>
      call('PUT', `/workspaces/${ws}/files/in/big.bin?offset=${offset}`, body, headers)

    it('一块一块追加，最后一块带总大小和摘要，校验通过才出现正式文件', async () => {
      await start()
      const ws = await workspace()
      const first = await chunk(ws, 0, data.subarray(0, 8))
      expect(first.status).toBe(200)
      expect(first.body).toMatchObject({ size: 8, complete: false })
      expect((await call('GET', `/workspaces/${ws}/files?dir=in`)).body.files).toEqual([])
      expect((await chunk(ws, 8, data.subarray(8, 16))).body.size).toBe(16)
      const last = await chunk(ws, 16, data.subarray(16), { 'x-total-size': String(data.length), 'x-sha256': sha(data) })
      expect(last.status).toBe(201)
      expect(last.body).toMatchObject({ size: 20, complete: true })
      expect(readFileSync(join(root, 'work', `ws-${ws}`, 'in', 'big.bin'))).toEqual(data)
      expect((await call('GET', `/workspaces/${ws}/files?dir=in`)).body.files).toEqual([{ path: 'in/big.bin', size: 20 }])
    })

    it('偏移对不上返回 409 和已有的大小，内容不动；问已收多少也行', async () => {
      await start()
      const ws = await workspace()
      await chunk(ws, 0, data.subarray(0, 8))
      const wrong = await chunk(ws, 12, data.subarray(12))
      expect(wrong.status).toBe(409)
      expect(wrong.body.code).toBe('offset_mismatch')
      expect(wrong.body.details.size).toBe(8)
      const known = await call('GET', `/workspaces/${ws}/files/in/big.bin?partial=1`)
      expect(known.body).toEqual({ size: 8, complete: false })
      // 按报的大小接着传。
      const rest = await chunk(ws, 8, data.subarray(8), { 'x-total-size': '20', 'x-sha256': sha(data) })
      expect(rest.status).toBe(201)
      expect((await call('GET', `/workspaces/${ws}/files/in/big.bin?partial=1`)).body).toEqual({ size: 20, complete: true })
    })

    it('整体摘要对不上就丢掉已收的内容，返回 400，可以从头再传', async () => {
      await start()
      const ws = await workspace()
      await chunk(ws, 0, data.subarray(0, 10))
      const bad = await chunk(ws, 10, data.subarray(10), { 'x-total-size': '20', 'x-sha256': sha('other') })
      expect(bad.status).toBe(400)
      expect(bad.body.code).toBe('digest_mismatch')
      expect((await call('GET', `/workspaces/${ws}/files/in/big.bin?partial=1`)).body).toEqual({ size: 0, complete: false })
      expect((await chunk(ws, 0, data, { 'x-total-size': '20', 'x-sha256': sha(data) })).status).toBe(201)
    })

    it('收到的比总大小多返回 400；偏移不是整数返回 400', async () => {
      await start()
      const ws = await workspace()
      expect((await chunk(ws, 0, data, { 'x-total-size': '5' })).status).toBe(400)
      expect((await call('PUT', `/workspaces/${ws}/files/a.bin?offset=abc`, 'x')).status).toBe(400)
    })

    it('一块传到一半断开，退回到这块之前的大小', async () => {
      await start()
      const ws = await workspace()
      await chunk(ws, 0, data.subarray(0, 8))
      await new Promise<void>((resolve) => {
        const req = httpRequest(new URL(`${agent.url}/workspaces/${ws}/files/in/big.bin?offset=8`), {
          method: 'PUT',
          headers: { 'content-length': '12' },
        })
        req.on('error', () => resolve())
        req.write('xxxx')
        setTimeout(() => req.destroy(), 100)
      })
      await sleep(200)
      expect((await call('GET', `/workspaces/${ws}/files/in/big.bin?partial=1`)).body.size).toBe(8)
    })

    it('分块传的模板文件，收齐后也换占位符', async () => {
      await start()
      const ws = await workspace()
      const text = Buffer.from('{"dir": "{{workspace}}"}')
      await call('PUT', `/workspaces/${ws}/files/c.json?offset=0`, text.subarray(0, 5), { 'x-template': '1' })
      await call('PUT', `/workspaces/${ws}/files/c.json?offset=5`, text.subarray(5), { 'x-template': '1', 'x-total-size': String(text.length) })
      const fetched = await call('GET', `/workspaces/${ws}/files/c.json`)
      expect(fetched.text).toBe(`{"dir": "${join(root, 'work', `ws-${ws}`)}"}`)
    })
  })

  it('检查记录里有每次起进程的命令行、工作目录和环境变量', async () => {
    await start()
    const ws = await workspace()
    const run = await call('POST', `/workspaces/${ws}/runs`, {
      environment: 'tool',
      script: { builtin: 'echo.js' },
      args: ['{{workspace}}'],
      vars: { GREETING: 'hi' },
    })
    await waitRun(ws, run.body.id)
    const audit = await call('GET', '/audit')
    const entry = audit.body.entries.find((item: { kind: string }) => item.kind === 'run')
    expect(entry.environment).toBe('tool')
    expect(entry.argv.slice(-2)).toEqual([join(root, 'envs', 'tool', 'echo.js'), join(root, 'work', `ws-${ws}`)])
    expect(entry.cwd).toBe(join(root, 'work', `ws-${ws}`))
    expect(entry.vars).toMatchObject({ GREETING: 'hi', FROM_ENV: 'yes' })
  })
})

describe('启动时复制数据目录', () => {
  it('复制到固定位置，副本只属于自己、别人写不了，符号链接换成真文件；原目录不动，不存在的跳过，复制失败不拦启动', async () => {
    const tool = writeEnvironment('nltk')
    // 原目录模仿挂进来的环境：组和其他人可写，还有一个指向别处的符号链接。
    const data = join(tool.root, 'python', 'nltk_data')
    mkdirSync(join(data, 'corpora', 'cmudict'), { recursive: true })
    writeFileSync(join(data, 'corpora', 'cmudict', 'cmudict'), 'GPT  JH IY1 P IY1 T IY1')
    writeFileSync(join(root, 'elsewhere.zip'), 'zip')
    symlinkSync(join(root, 'elsewhere.zip'), join(data, 'corpora', 'cmudict.zip'))
    chmodSync(join(data, 'corpora'), 0o777)
    chmodSync(join(data, 'corpora', 'cmudict', 'cmudict'), 0o666)
    // 上次启动留下的副本要整个换掉。
    const copy = join(root, 'system', 'share', 'nltk_data')
    mkdirSync(copy, { recursive: true })
    writeFileSync(join(copy, 'stale.txt'), 'old')

    agent = await startAgent({
      host: '127.0.0.1',
      port: 0,
      workDir: join(root, 'work'),
      cacheDir: join(root, 'cache'),
      gpu: false,
      environments: {
        nltk: {
          python: tool.python,
          root: tool.root,
          copies: [
            { from: data, to: copy },
            { from: join(root, 'none'), to: join(root, 'system', 'none') },
            // 目标的上一级是个文件，复制必然失败。
            { from: data, to: join(root, 'elsewhere.zip', 'nltk_data') },
          ],
        },
      },
    })

    const mode = (path: string) => lstatSync(path).mode & 0o777
    expect(existsSync(join(copy, 'stale.txt'))).toBe(false)
    expect(readFileSync(join(copy, 'corpora', 'cmudict', 'cmudict'), 'utf8')).toBe('GPT  JH IY1 P IY1 T IY1')
    expect(mode(copy)).toBe(0o755)
    expect(mode(join(copy, 'corpora'))).toBe(0o755)
    expect(mode(join(copy, 'corpora', 'cmudict', 'cmudict'))).toBe(0o644)
    expect(lstatSync(join(copy, 'corpora', 'cmudict.zip')).isFile()).toBe(true)
    expect(readFileSync(join(copy, 'corpora', 'cmudict.zip'), 'utf8')).toBe('zip')
    expect(statSync(join(copy, 'corpora', 'cmudict', 'cmudict')).uid).toBe(process.getuid!())

    expect(mode(join(data, 'corpora'))).toBe(0o777)
    expect(mode(join(data, 'corpora', 'cmudict', 'cmudict'))).toBe(0o666)
    expect(lstatSync(join(data, 'corpora', 'cmudict.zip')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(root, 'system', 'none'))).toBe(false)
    expect((await call('GET', '/health')).status).toBe(200)
  })
})

describe('模型缓存', () => {
  it('按摘要缓存，放进工作目录不用重传', async () => {
    await start()
    const weights = Buffer.from('fake weights')
    const digest = sha(weights)
    expect((await call('GET', `/cache/${digest}`)).status).toBe(404)
    const put = await call('PUT', `/cache/${digest}?name=model.pth`, weights)
    expect(put.status).toBe(201)
    expect(put.body.path).toBe(join(root, 'cache', digest, 'model.pth'))
    expect((await call('GET', `/cache/${digest}`)).body.path).toBe(put.body.path)

    const ws = await workspace()
    expect((await call('POST', `/workspaces/${ws}/links`, { path: 'models/m.pth', sha256: digest })).status).toBe(201)
    expect((await call('GET', `/workspaces/${ws}/files/models/m.pth`)).text).toBe('fake weights')
    const missing = await call('POST', `/workspaces/${ws}/links`, { path: 'x.pth', sha256: sha('none') })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('not_cached')
  })

  it('摘要对不上不进缓存', async () => {
    await start()
    const put = await call('PUT', `/cache/${sha('a')}?name=m.pth`, 'b')
    expect(put.status).toBe(400)
    expect(put.body.code).toBe('digest_mismatch')
    expect((await call('GET', `/cache/${sha('a')}`)).status).toBe(404)
  })

  it('删工作目录不影响缓存', async () => {
    await start()
    const digest = sha('w')
    await call('PUT', `/cache/${digest}?name=w.bin`, 'w')
    const ws = await workspace()
    await call('POST', `/workspaces/${ws}/links`, { path: 'w.bin', sha256: digest })
    await call('DELETE', `/workspaces/${ws}`)
    expect((await call('GET', `/cache/${digest}`)).status).toBe(200)
  })
})

describe('常驻进程', () => {
  const service = (extra: Record<string, unknown> = {}) => ({
    name: 'tts',
    environment: 'tool',
    script: { builtin: 'serve.js' },
    args: ['{{port}}', '{{service}}/conf.txt'],
    files: { 'conf.txt': 'config-a' },
    readyPath: '/ready',
    idleMs: 60_000,
    ...extra,
  })

  // 起常驻进程：POST 立即返回，再长轮询状态直到不是 starting。
  const startService = async (body: Record<string, unknown>) => {
    const posted = await call('POST', '/services', body)
    if (posted.status !== 200) return posted
    for (let i = 0; i < 20; i++) {
      const info = await call('GET', `/services/${body.name as string}?wait=1000`)
      if (info.body.status !== 'starting') return info
    }
    throw new Error('常驻进程一直在启动')
  }

  it('POST 立即返回 starting，轮询到 running 后请求经计算容器转发', async () => {
    await start()
    const posted = await call('POST', '/services', service())
    expect(posted.status).toBe(200)
    expect(posted.body).toMatchObject({ name: 'tts', status: 'starting', environment: 'tool' })
    const started = await startService(service())
    expect(started.body).toMatchObject({ name: 'tts', status: 'running', id: posted.body.id })
    const proxied = await call('POST', '/services/tts/http/tts?x=1', { text: 'hi' })
    expect(proxied.status).toBe(200)
    expect(proxied.body).toMatchObject({ path: '/tts?x=1', method: 'POST', body: '{"text":"hi"}', config: 'config-a' })
    const health = await call('GET', '/health')
    expect(health.body.services).toEqual([expect.objectContaining({ name: 'tts', status: 'running' })])
  })

  it('正在起或已经在跑，再 POST 都返回同一个', async () => {
    await start()
    const first = await call('POST', '/services', service())
    const during = await call('POST', '/services', service())
    expect(during.body).toMatchObject({ id: first.body.id, status: 'starting' })
    await startService(service())
    const after = await call('POST', '/services', service())
    expect(after.body).toMatchObject({ id: first.body.id, status: 'running' })
  })

  it('长轮询：还在启动时等到状态变了才回，不带 wait 当场回', async () => {
    await start()
    await call('POST', '/services', service())
    expect((await call('GET', '/services/tts')).body.status).toBe('starting')
    const waited = await call('GET', '/services/tts?wait=10000')
    expect(waited.body.status).toBe('running')
  })

  it('空闲到时自动停下，之后再要就重新起一个', async () => {
    await start()
    const first = await startService(service({ idleMs: 300 }))
    // 一直有请求就不停。
    for (let i = 0; i < 4; i++) {
      await sleep(150)
      expect((await call('GET', '/services/tts/http/ping')).status).toBe(200)
    }
    // 慢请求进行中也不算空闲。
    const slow = call('GET', '/services/tts/http/slow')
    await sleep(100)
    expect((await slow).text).toBe('slow done')
    await sleep(700)
    expect((await call('GET', '/services/tts')).body.status).toBe('stopped')
    const stopped = await call('GET', '/services/tts/http/ping')
    expect(stopped.status).toBe(503)
    expect(stopped.body.code).toBe('service_stopped')

    const again = await startService(service({ idleMs: 300 }))
    expect(again.body.status).toBe('running')
    expect(again.body.id).not.toBe(first.body.id)
  })

  it('临时文件随常驻进程停下删掉', async () => {
    await start()
    await startService(service())
    const audio = Buffer.from('RIFF....')
    const digest = sha(audio)
    expect((await call('GET', `/services/tts/files/${digest}`)).status).toBe(404)
    const put = await call('PUT', `/services/tts/files/${digest}?name=ref.wav`, audio)
    expect(put.status).toBe(201)
    expect(existsSync(put.body.path)).toBe(true)
    expect((await call('GET', `/services/tts/files/${digest}`)).body.path).toBe(put.body.path)
    expect((await call('DELETE', '/services/tts')).status).toBe(204)
    expect(existsSync(put.body.path)).toBe(false)
    expect(readdirSync(join(root, 'work')).filter((name) => name.startsWith('svc-'))).toEqual([])
  })

  it('起不来时停下，状态里带着原来的 502 和日志', async () => {
    await start()
    const failed = await startService(service({ script: { builtin: 'crash.js' } }))
    expect(failed.body.status).toBe('stopped')
    expect(failed.body.failure.status).toBe(502)
    expect(failed.body.failure.error.code).toBe('service_failed')
    expect(JSON.stringify(failed.body.failure.error.details.log)).toContain('boom')
    // 失败的可以重新起，换一个编号。
    const again = await call('POST', '/services', service())
    expect(again.body.status).toBe('starting')
    expect(again.body.id).not.toBe(failed.body.id)
  })

  it('环境不可用时不起，返回 409', async () => {
    await start()
    const failed = await call('POST', '/services', service({ environment: 'broken' }))
    expect(failed.status).toBe(409)
    expect(failed.body.code).toBe('environment_unavailable')
  })

  it('关闭时停掉常驻进程', async () => {
    await start()
    await startService(service())
    await agent.close()
    await expect(fetch(`${agent.url}/health`)).rejects.toThrow()
  })
})
