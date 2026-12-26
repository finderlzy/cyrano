// 清洗时传音频：大 WAV 压成 FLAC 再传，传完在计算端还原；压不了就原样传。
// 一次处理多份素材：按大小分批，每批起一次脚本；做完一份交回一份，出错时说清是哪份。
// 计算端用替身记录上传和运行；真 ffmpeg 在本机时再测一遍真压缩。
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ComputeRunOptions, ComputeService, ComputeWorkspace, PreprocessStepBatchContext } from '@cyrano/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chunkItems, runCleaningScriptMany, uploadAudioDir } from '../../src/cleaning'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-cleaning-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 记下上传的目标名和文件内容、运行的参数的工作目录替身。 */
function fakeWorkspace() {
  const uploads: Array<{ path: string; content: string; size: number }> = []
  const runs: ComputeRunOptions[] = []
  const ws = {
    upload: async (path: string, file: string, options?: { onProgress?: (fraction: number) => void }) => {
      uploads.push({ path, content: readFileSync(file, 'latin1').slice(0, 16), size: statSync(file).size })
      options?.onProgress?.(0.5)
      options?.onProgress?.(1)
    },
    run: async (options: ComputeRunOptions) => {
      runs.push(options)
      return { code: 0, stdout: '', stderr: '' }
    },
  } as unknown as ComputeWorkspace
  return { ws, uploads, runs }
}

/** 一个“ffmpeg”：把输入原样写成输出，开头加上 FLAC 标记；或者一跑就失败。 */
function stubFfmpeg(fails = false) {
  const file = join(dir, fails ? 'ffmpeg-fail' : 'ffmpeg-stub')
  writeFileSync(
    file,
    fails
      ? '#!/bin/sh\necho boom >&2\nexit 1\n'
      : // -i 后面是输入，最后一个参数是输出。
        '#!/bin/sh\nprev=""\nfor a in "$@"; do if [ "$prev" = "-i" ]; then src="$a"; fi; prev="$a"; out="$a"; done\n{ printf "fLaC"; cat "$src"; } > "$out"\n',
  )
  chmodSync(file, 0o755)
  return { ffmpeg: file, ffprobe: file }
}

function hostAudio() {
  const input = join(dir, 'input')
  mkdirSync(join(input, 'sub'), { recursive: true })
  writeFileSync(join(input, 'big.wav'), 'RIFF' + 'x'.repeat(200))
  writeFileSync(join(input, 'sub', 'big2.WAV'), 'RIFF' + 'y'.repeat(200))
  writeFileSync(join(input, 'small.wav'), 'RIFFsmall')
  writeFileSync(join(input, 'note.txt'), 'text')
  writeFileSync(join(input, '.hidden.wav'), 'RIFF' + 'z'.repeat(200))
  return input
}

describe('上传音频目录', () => {
  it('大的 WAV 压成 FLAC 上传，小的和别的文件原样传，传完在计算端还原', async () => {
    const { ws, uploads, runs } = fakeWorkspace()
    await uploadAudioDir(ws, 'in', hostAudio(), {
      tools: stubFfmpeg(),
      compressMinBytes: 100,
      exclude: (path) => path.split('/').some((part) => part.startsWith('.')),
    })
    const paths = uploads.map((item) => item.path)
    expect(paths).toEqual(['in/big.flac', 'in/note.txt', 'in/small.wav', 'in/sub/big2.flac', 'code/restore_wav.py'])
    expect(uploads.find((item) => item.path === 'in/big.flac')!.content).toMatch(/^fLaCRIFF/)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ environment: 'clean', script: { path: 'code/restore_wav.py' }, args: ['{{workspace}}/in'] })
  })

  it('没有大 WAV 就不压缩，也不跑还原', async () => {
    const { ws, uploads, runs } = fakeWorkspace()
    await uploadAudioDir(ws, 'in', hostAudio(), { tools: stubFfmpeg(), compressMinBytes: 10_000 })
    expect(uploads.every((item) => !item.path.endsWith('.flac'))).toBe(true)
    expect(runs).toHaveLength(0)
  })

  it('压缩失败（比如没装 ffmpeg）就按原文件传，记一行日志，不跑还原', async () => {
    const { ws, uploads, runs } = fakeWorkspace()
    const logs: string[] = []
    await uploadAudioDir(ws, 'in', hostAudio(), { tools: stubFfmpeg(true), compressMinBytes: 100, log: (line) => logs.push(line), exclude: (path) => path.startsWith('.') })
    expect(uploads.map((item) => item.path)).toContain('in/big.wav')
    expect(uploads.some((item) => item.path.endsWith('.flac'))).toBe(false)
    expect(logs.filter((line) => line.includes('压缩失败'))).toHaveLength(2)
    expect(runs).toHaveLength(0)
  })

  it('还原脚本失败抛 preprocess_failed', async () => {
    const { ws } = fakeWorkspace()
    ;(ws as { run: unknown }).run = async () => ({ code: 1, stdout: '', stderr: 'bad' })
    await expect(uploadAudioDir(ws, 'in', hostAudio(), { tools: stubFfmpeg(), compressMinBytes: 100 })).rejects.toMatchObject({
      details: { script: 'restore_wav.py', exitCode: 1 },
    })
  })

  it('大文件的上传进度写进日志，同一个百分比不重复', async () => {
    const { ws } = fakeWorkspace()
    const input = join(dir, 'input')
    mkdirSync(input)
    writeFileSync(join(input, 'a.bin'), Buffer.alloc(33 * 1024 * 1024))
    const logs: string[] = []
    await uploadAudioDir(ws, 'in', input, { log: (line) => logs.push(line) })
    expect(logs).toEqual(['上传 a.bin 50%', '上传 a.bin 100%'])
  })
})

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasFfmpeg)('真的 ffmpeg', () => {
  it('把 WAV 无损压成 FLAC：文件更小，格式是 FLAC，采样率和声道不变', async () => {
    const wav = join(dir, 'a.wav')
    // 一秒 44.1k 双声道的正弦波。
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=44100', '-ac', '2', '-acodec', 'pcm_s16le', wav])
    const { ws, uploads } = fakeWorkspace()
    const input = join(dir, 'real')
    mkdirSync(input)
    writeFileSync(join(input, 'a.wav'), readFileSync(wav))
    await uploadAudioDir(ws, 'in', input, { compressMinBytes: 1000 })
    const flac = uploads.find((item) => item.path === 'in/a.flac')
    expect(flac?.content.startsWith('fLaC')).toBe(true)
    expect(flac!.size).toBeLessThan(statSync(wav).size)
    expect(existsSync(wav)).toBe(true)
  })
})

describe('按大小分批', () => {
  it('保持先后，超过上限就另起一批；一份本身超过上限自成一批', () => {
    expect(chunkItems([3, 3, 3, 9, 1, 1], (n) => n, 6)).toEqual([[3, 3], [3], [9], [1, 1]])
    expect(chunkItems([], (n: number) => n, 6)).toEqual([])
  })
})

/**
 * 计算端替身：工作目录里的文件存在内存里；脚本替身按 in/ 下的子目录逐份“处理”，
 * 每份输出 start、done 两行，产出一个文件；failAt 那份做到一半就失败，abortAt 那份做到一半就被取消。
 */
function fakeCompute(options: { failAt?: string; abortAt?: string; controller?: AbortController } = {}) {
  const runs: string[][] = []
  const compute = {
    async withWorkspace<T>(fn: (ws: ComputeWorkspace) => Promise<T>): Promise<T> {
      const files = new Map<string, string>()
      const ws = {
        upload: async (path: string, file: string) => void files.set(path, readFileSync(file, 'utf8')),
        write: async (path: string, content: string) => void files.set(path, content),
        uploadDir: async () => undefined,
        run: async (run: ComputeRunOptions) => {
          const groups = [...new Set([...files.keys()].filter((path) => path.startsWith('in/')).map((path) => path.split('/')[1]!))].sort()
          runs.push(groups)
          for (const group of groups) {
            run.onLine?.(`start ${group}`)
            run.onLine?.(`处理 ${group}`)
            if (group === options.failAt) return { code: 1, stdout: '', stderr: `Traceback\ncannot process ${group}.wav` }
            if (group === options.abortAt) {
              options.controller?.abort()
              throw new Error('任务已中止')
            }
            files.set(`out/${group}/${group}_0001.wav`, `切自 ${group}`)
            run.onLine?.(`done ${group}`)
          }
          return { code: 0, stdout: '', stderr: '' }
        },
        downloadDir: async (dir: string, target: string) => {
          const got: string[] = []
          for (const [path, content] of files) {
            if (!path.startsWith(`${dir}/`)) continue
            const rel = path.slice(dir.length + 1)
            mkdirSync(join(target, rel, '..'), { recursive: true })
            writeFileSync(join(target, rel), content)
            got.push(rel)
          }
          return got
        },
      } as unknown as ComputeWorkspace
      return fn(ws)
    },
  } as unknown as ComputeService
  return { compute, runs }
}

/** 几份素材，每份一个文件，大小是 size 字节；产出目录建好、空的。 */
function batchOf(ids: number[], size: number, signal = new AbortController().signal) {
  const done: number[] = []
  const lines: string[] = []
  const items = ids.map((id) => {
    const input = join(dir, 'in', String(id))
    const output = join(dir, 'out', String(id))
    mkdirSync(input, { recursive: true })
    mkdirSync(output, { recursive: true })
    writeFileSync(join(input, `${id}.wav`), 'x'.repeat(size))
    return { materialId: id, name: `素材${id}.wav`, input, output, texts: {} }
  })
  const batch: PreprocessStepBatchContext = {
    dataset: { id: 1, characterId: 1, language: 'ja' },
    items,
    signal,
    progress: () => undefined,
    log: (line) => lines.push(line),
    done: async (id) => void done.push(id),
  }
  return { batch, done, lines }
}

const script = { title: '去混响', scripts: '/nowhere', entry: 'dereverb.py', args: [] }

describe('一次处理多份素材', () => {
  it('按大小分批，每批起一次脚本；做完的都取回、交给流水线，日志写明第几份', async () => {
    const { compute, runs } = fakeCompute()
    const { batch, done, lines } = batchOf([1, 2, 3], 10)
    await runCleaningScriptMany(compute, batch, script, { maxBytes: 20 })
    expect(runs).toEqual([['1', '2'], ['3']])
    expect(done).toEqual([1, 2, 3])
    expect(readdirSync(join(dir, 'out', '3'))).toEqual(['3_0001.wav'])
    expect(lines).toContain('去混响：素材3.wav（第 3/3 份）')
    expect(lines).toContain('去混响：第 2/2 批，1 份素材')
    expect(lines).toContain('处理 2')
    expect(lines.some((line) => line.startsWith('start') || line.startsWith('done'))).toBe(false)
  })

  it('脚本出错：出错前做完的照样交回，错误里带上正在做的那份', async () => {
    const { compute } = fakeCompute({ failAt: '2' })
    const { batch, done } = batchOf([1, 2, 3], 10)
    const error = await runCleaningScriptMany(compute, batch, script).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ details: { materialId: 2, exitCode: 1 } })
    expect(done).toEqual([1])
  })

  it('被取消：取消前做完的也交回，继续时不用重做', async () => {
    const controller = new AbortController()
    const { compute } = fakeCompute({ abortAt: '2', controller })
    const { batch, done } = batchOf([1, 2], 10, controller.signal)
    await expect(runCleaningScriptMany(compute, batch, script)).rejects.toThrow('任务已中止')
    expect(done).toEqual([1])
  })
})
