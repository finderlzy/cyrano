import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InvalidMediaError, probeMediaDuration } from '@cyrano/server-util/media'
import { installFakeMedia } from '@cyrano/server-util/testing'
import { InvalidAudioError, audioMediaType, probeDuration, wavDuration } from '../../src/audio'
import { makeWav } from '../../src/testing'

describe('wavDuration：直接读 WAV 头得出时长', () => {
  it('单声道 16 位', () => {
    expect(wavDuration(makeWav(5))).toBeCloseTo(5, 5)
    expect(wavDuration(makeWav(3))).toBe(3)
    expect(wavDuration(makeWav(12.4))).toBeCloseTo(12.4, 3)
  })

  it('立体声 24 位 44.1k：按每秒字节数算，不假设格式', () => {
    const wav = makeWav(4, 44100)
    wav.writeUInt16LE(2, 22)
    wav.writeUInt16LE(24, 34)
    wav.writeUInt32LE(44100 * 2 * 3, 28)
    wav.writeUInt32LE(4 * 44100 * 2 * 3, 40)
    const body = Buffer.concat([wav.subarray(0, 44), Buffer.alloc(4 * 44100 * 2 * 3)])
    expect(wavDuration(body)).toBeCloseTo(4, 5)
  })

  it('data 前面有别的块（LIST）也能找到', () => {
    const wav = makeWav(6)
    const list = Buffer.alloc(8 + 10)
    list.write('LIST', 0)
    list.writeUInt32LE(10, 4)
    const withList = Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)])
    expect(wavDuration(withList)).toBeCloseTo(6, 5)
  })

  it('块长度为奇数时按 WAV 规则补一个字节对齐', () => {
    const wav = makeWav(6)
    const list = Buffer.alloc(8 + 3 + 1)
    list.write('LIST', 0)
    list.writeUInt32LE(3, 4)
    expect(wavDuration(Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)]))).toBeCloseTo(6, 5)
  })

  it('data 长度写成 0xFFFFFFFF（边录边写）或比文件长（被截断）时，以实际数据为准', () => {
    const streaming = makeWav(5)
    streaming.writeUInt32LE(0xffffffff, 40)
    expect(wavDuration(streaming)).toBeCloseTo(5, 5)

    const truncated = makeWav(8).subarray(0, 44 + 16000 * 2 * 5)
    expect(wavDuration(truncated)).toBeCloseTo(5, 5)
  })

  it('不是 WAV 返回 null，交给别的办法', () => {
    expect(wavDuration(Buffer.from('ID3\u0003\u0000\u0000mp3 data'))).toBeNull()
    expect(wavDuration(Buffer.alloc(0))).toBeNull()
  })

  it('是 WAV 但损坏：缺少格式块、没有数据块、每秒字节数为零', () => {
    const noFmt = makeWav(5)
    noFmt.write('junk', 12)
    expect(() => wavDuration(noFmt)).toThrowError(InvalidAudioError)

    expect(() => wavDuration(makeWav(5).subarray(0, 36))).toThrowError(InvalidAudioError)

    const zeroRate = makeWav(5)
    zeroRate.writeUInt32LE(0, 28)
    expect(() => wavDuration(zeroRate)).toThrowError(InvalidAudioError)
  })
})

describe('probeDuration', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cyrano-audio-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('WAV 直接读文件头，不调 ffprobe', async () => {
    const file = join(dir, 'a.wav')
    await writeFile(file, makeWav(5))
    const probe = vi.fn()
    expect(await probeDuration(file, probe)).toBeCloseTo(5, 5)
    expect(probe).not.toHaveBeenCalled()
  })

  it('其他格式在宿主一侧交给 ffprobe 量', async () => {
    const file = join(dir, 'a.mp3')
    await writeFile(file, 'not a wav')
    const probe = vi.fn(async () => 6.25)
    expect(await probeDuration(file, probe)).toBe(6.25)
    expect(probe).toHaveBeenCalledWith(file)
  })

  it('ffprobe 说读不出声音：抛无效音频', async () => {
    const file = join(dir, 'a.bin')
    await writeFile(file, 'garbage')
    const probe = vi.fn(async () => Promise.reject(new InvalidMediaError('没有可用的声音')))
    await expect(probeDuration(file, probe)).rejects.toBeInstanceOf(InvalidAudioError)
  })

  it('用真的 ffprobe 替身：认得的格式给出时长，认不得的抛无效音频', async () => {
    const tools = installFakeMedia(join(dir, 'bin'))
    const fake = join(dir, 'a.mkv')
    await writeFile(fake, 'FAKEMEDIA 7.5')
    expect(await probeDuration(fake, (file) => probeMediaDuration(file, tools))).toBe(7.5)
    const junk = join(dir, 'b.bin')
    await writeFile(junk, 'garbage')
    await expect(probeDuration(junk, (file) => probeMediaDuration(file, tools))).rejects.toBeInstanceOf(InvalidAudioError)
  })

  it('ffprobe 自己运行失败（没装）原样抛出，不当成音频有问题', async () => {
    const file = join(dir, 'a.bin')
    await writeFile(file, 'garbage')
    const boom = new Error('spawn ffprobe ENOENT')
    await expect(probeDuration(file, async () => Promise.reject(boom))).rejects.toBe(boom)
  })
})

describe('audioMediaType：试听时告诉浏览器是什么音频', () => {
  it('按文件内容认，不看扩展名（上传的文件名可能是任何东西）', () => {
    expect(audioMediaType(makeWav(1), '.bin')).toBe('audio/wav')
    expect(audioMediaType(Buffer.from('fLaC....'), '')).toBe('audio/flac')
    expect(audioMediaType(Buffer.from('OggS....'), '')).toBe('audio/ogg')
    expect(audioMediaType(Buffer.from('ID3\u0004....'), '')).toBe('audio/mpeg')
    expect(audioMediaType(Buffer.from([0xff, 0xfb, 0x90, 0x00]), '')).toBe('audio/mpeg')
  })

  it('认不出内容时看扩展名，再认不出就是通用二进制', () => {
    expect(audioMediaType(Buffer.from('????????'), '.m4a')).toBe('audio/mp4')
    expect(audioMediaType(Buffer.from('????????'), '.xyz')).toBe('application/octet-stream')
  })
})
