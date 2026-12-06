// 配音接口测试的公共部分：起宿主（环境就绪、计算容器和 GSV 是替身、ffmpeg 是真的）、发请求、
// 备好角色、参考音频和模型，造视频和字幕，等任务结束。
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuiltinPlugins, createHost, type Host } from '@cyrano/host'
import { createNotReadyCheck, createReadyCheck } from '@cyrano/plugin-environment/testing'
import { installFakeGsv, startFakeCompute, writeFakeModel, type FakeModelOptions } from '@cyrano/plugin-gsv/testing'
import { makeWav } from '@cyrano/plugin-gsv-model/testing'
import type { DubbingDetail, DubbingExport, DubbingLine, Task } from '@cyrano/shared'

export interface Reply {
  status: number
  body: any
  type: string
}

export interface Harness {
  root: string
  dataDir: string
  host: Host
  /** 计算容器的地址，用来数推理服务启动了几次。 */
  computeUrl: string
  video: string
  /** 一段只有声音的音频（wav）。 */
  audio: string
  request(path: string, init?: RequestInit): Promise<Reply>
  send(method: string, path: string, body?: unknown): Promise<Reply>
  form(path: string, fields: Record<string, string>, files: Record<string, string>): Promise<Reply>
  character(name?: string): Promise<{ id: number }>
  reference(characterId: number, text?: string): Promise<{ id: number }>
  model(characterId: number, name: string, options?: FakeModelOptions): Promise<{ id: number }>
  createProject(input?: { title?: string; characterId?: number; kind?: 'subtitle' | 'voice' }): Promise<DubbingDetail>
  /** 按材料新建，返回原始响应，方便测错误。text 是文稿正文，files 是要上传的文件（字段名到路径）。 */
  createMaterial(input: {
    material: string
    title?: string
    characterId?: number
    language?: string
    text?: string
    files?: Record<string, string>
  }): Promise<Reply>
  /** 把一段 srt 文本写成文件，返回路径。 */
  srtFile(text: string): string
  /** 写一个文本文件。 */
  textFile(name: string, text: string): string
  /** 导入 srt 文本；replace 为真时替换已有台词表。 */
  importSrt(dubbingId: number, text: string, replace?: boolean): Promise<Reply>
  project(id: number): Promise<DubbingDetail>
  lines(id: number, size?: number): Promise<{ items: DubbingLine[]; total: number }>
  line(id: number, lineId: number): Promise<DubbingLine>
  patchLine(id: number, lineId: number, body: Record<string, unknown>): Promise<Reply>
  synthesize(id: number, body?: Record<string, unknown>): Promise<Reply>
  export(id: number, body?: Record<string, unknown>): Promise<Reply>
  task(id: number): Promise<Task>
  waitTask(id: number, ms?: number): Promise<Task>
  /** 计算容器里推理服务启动过几次。 */
  serviceStarts(): Promise<number>
  setPlugin(name: string, enabled: boolean): Promise<Reply>
  close(): Promise<void>
}

/** 造一段只有声音的音频。 */
export function makeAudio(file: string, seconds = 12): string {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=44100:duration=${seconds}`, file])
  return file
}

/** 造一段测试视频：有画面也有声音。 */
export function makeVideo(file: string, seconds = 12, withAudio = true): string {
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=160x120:rate=10:duration=${seconds}`,
  ]
  if (withAudio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${seconds}`)
  args.push('-c:v', 'mpeg4', '-pix_fmt', 'yuv420p')
  if (withAudio) args.push('-c:a', 'aac', '-shortest')
  args.push(file)
  execFileSync('ffmpeg', args)
  return file
}

export const sampleSrt = `1
00:00:00,000 --> 00:00:01,000
第一句

2
00:00:01,500 --> 00:00:02,500
第二句

3
00:00:03,000 --> 00:00:04,000
第三句
`

export async function startHarness(options: { environmentNotReady?: boolean } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'cyrano-dubbing-api-'))
  // 配音的导出要真的混音，所以替身回一段能播放的 WAV。
  installFakeGsv(root, { ttsWav: true, ttsSeconds: 2 })
  const compute = await startFakeCompute(root)
  const dataDir = join(root, 'data')
  const fixtures = join(root, 'fixtures')
  mkdirSync(fixtures, { recursive: true })
  const video = makeVideo(join(fixtures, '测试视频.mp4'))
  const audio = makeAudio(join(fixtures, '我的录音.wav'))

  const host = await createHost({
    rootDir: root,
    dataDir,
    port: 0,
    webDist: null,
    quiet: true,
    // 真正用宿主上的 ffmpeg：探视频时长、混音、导出都走生产代码。
    definitions: createBuiltinPlugins({
      environmentCheck: options.environmentNotReady ? createNotReadyCheck() : createReadyCheck(),
      compute: compute.builtins.compute,
    }),
  })

  const request = async (path: string, init: RequestInit = {}): Promise<Reply> => {
    const response = await fetch(`${host.url}${path}`, init)
    const type = response.headers.get('content-type') ?? ''
    const raw = Buffer.from(await response.arrayBuffer())
    let body: unknown = raw
    if (type.includes('json')) body = JSON.parse(raw.toString())
    else if (!raw.length) body = null
    return { status: response.status, body, type }
  }
  const send = (method: string, path: string, body?: unknown) =>
    request(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const form = (path: string, fields: Record<string, string>, files: Record<string, string>) => {
    const data = new FormData()
    for (const [key, value] of Object.entries(fields)) data.append(key, value)
    for (const [key, file] of Object.entries(files)) {
      data.append(key, new Blob([readFileSync(file)]), file.split('/').pop())
    }
    return request(path, { method: 'POST', body: data })
  }
  const expectStatus = (reply: Reply, status: number, what: string) => {
    if (reply.status !== status) throw new Error(`${what}失败：${reply.status} ${JSON.stringify(reply.body)}`)
    return reply.body
  }
  const task = async (id: number) => (await request(`/api/tasks/${id}`)).body as Task

  const harness: Harness = {
    root,
    dataDir,
    host,
    computeUrl: compute.url,
    video,
    audio,
    request,
    send,
    form,
    async character(name = '小明') {
      return expectStatus(await send('POST', '/api/characters', { name, language: 'zh' }), 201, '新建角色')
    },
    async reference(characterId, text = '参考文本') {
      const file = join(fixtures, `ref-${Date.now()}.wav`)
      writeFileSync(file, makeWav(5))
      return expectStatus(
        await form('/api/gsv/references', { characterId: String(characterId), text }, { file }),
        201,
        '登记参考音频',
      )
    },
    async model(characterId, name, options = {}) {
      const files = writeFakeModel(join(fixtures, name), name, options)
      return expectStatus(
        await form('/api/gsv/models', { characterId: String(characterId), name }, { gpt: files.gptPath, sovits: files.sovitsPath }),
        201,
        '导入模型',
      )
    },
    async createProject(input = {}) {
      return expectStatus(
        await form(
          '/api/dubbings',
          { title: input.title ?? '第一集', characterId: String(input.characterId ?? 1), kind: input.kind ?? 'subtitle' },
          { file: video },
        ),
        201,
        '新建配音工程',
      )
    },
    createMaterial(input) {
      const fields: Record<string, string> = {
        title: input.title ?? '一份材料',
        characterId: String(input.characterId ?? 1),
        material: input.material,
      }
      if (input.language) fields.language = input.language
      if (input.text !== undefined) fields.text = input.text
      return form('/api/dubbings', fields, input.files ?? {})
    },
    srtFile(text) {
      const file = join(fixtures, `subtitle-${Date.now()}-${Math.random().toString(36).slice(2)}.srt`)
      writeFileSync(file, text)
      return file
    },
    textFile(name, text) {
      const file = join(fixtures, name)
      writeFileSync(file, text)
      return file
    },
    importSrt(dubbingId, text, replace = false) {
      const file = join(fixtures, `subtitle-${Date.now()}.srt`)
      writeFileSync(file, text)
      return form(`/api/dubbings/${dubbingId}/import`, replace ? { replace: 'true' } : {}, { file })
    },
    async project(id) {
      return expectStatus(await request(`/api/dubbings/${id}`), 200, '读工程')
    },
    async lines(id, size = 100) {
      return expectStatus(await request(`/api/dubbings/${id}/lines?page=1&size=${size}`), 200, '读台词表')
    },
    async line(id, lineId) {
      const page = await harness.lines(id, 100)
      const found = page.items.find((item) => item.id === lineId)
      if (!found) throw new Error(`台词 ${lineId} 不在工程 ${id} 里`)
      return found
    },
    patchLine(id, lineId, body) {
      return send('PATCH', `/api/dubbings/${id}/lines/${lineId}`, body)
    },
    synthesize(id, body) {
      return send('POST', `/api/dubbings/${id}/synthesize`, body)
    },
    export(id, body) {
      return send('POST', `/api/dubbings/${id}/exports`, body)
    },
    task,
    async waitTask(id, ms = 60_000) {
      const deadline = Date.now() + ms
      for (;;) {
        const current = await task(id)
        if (!['queued', 'running'].includes(current.status)) return current
        if (Date.now() > deadline) throw new Error(`任务 ${id} 超时：${JSON.stringify(current)}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
    async serviceStarts() {
      const audit = (await (await fetch(`${compute.url}/audit`)).json()) as {
        entries: Array<{ kind: string }>
      }
      return audit.entries.filter((entry) => entry.kind === 'service').length
    },
    setPlugin(name, enabled) {
      return send('PATCH', `/api/plugins/${name}`, { enabled })
    },
    async close() {
      await host.close()
      await compute.close()
      await rm(root, { recursive: true, force: true })
    },
  }
  return harness
}
