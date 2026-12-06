// 宿主一侧的音视频处理：量时长、转成 WAV，用 ffmpeg 和 ffprobe（这里是替身，参数约定与真工具相同）。
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  audioBufferDuration,
  convertToWav,
  defaultMediaTools,
  InvalidMediaError,
  probeMediaDuration,
  sliceWavFile,
} from '../../src/media'
import { installFakeMedia } from '../../src/testing'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cyrano-media-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('量时长', () => {
  it('有声音就给出秒数', async () => {
    const tools = installFakeMedia(join(dir, 'bin'))
    writeFileSync(join(dir, 'a.mkv'), 'FAKEMEDIA 12.5')
    expect(await probeMediaDuration(join(dir, 'a.mkv'), tools)).toBe(12.5)
  })

  it('读不出声音抛 InvalidMediaError，ffprobe 的原文只放进 reason', async () => {
    const tools = installFakeMedia(join(dir, 'bin'))
    writeFileSync(join(dir, 'a.bin'), 'garbage')
    const error = await probeMediaDuration(join(dir, 'a.bin'), tools).catch((e) => e)
    expect(error).toBeInstanceOf(InvalidMediaError)
    expect(error.message).not.toContain('Invalid data')
    expect(error.reason).toContain('Invalid data')
  })

  it('ffprobe 没装时原样抛出，不当成文件有问题', async () => {
    writeFileSync(join(dir, 'a.bin'), 'garbage')
    const error = await probeMediaDuration(join(dir, 'a.bin'), { ffmpeg: '/nope/ffmpeg', ffprobe: '/nope/ffprobe' }).catch((e) => e)
    expect(error).not.toBeInstanceOf(InvalidMediaError)
  })
})

describe('转成 WAV', () => {
  it('视频的声音转成 WAV', async () => {
    const tools = installFakeMedia(join(dir, 'bin'))
    writeFileSync(join(dir, 'a.mkv'), 'FAKEMEDIA 2')
    await convertToWav(join(dir, 'a.mkv'), join(dir, 'a.wav'), tools)
    expect(readFileSync(join(dir, 'a.wav')).toString('ascii', 0, 4)).toBe('RIFF')
  })

  it('解不开时抛 InvalidMediaError', async () => {
    const tools = installFakeMedia(join(dir, 'bin'))
    writeFileSync(join(dir, 'a.bin'), 'garbage')
    await expect(convertToWav(join(dir, 'a.bin'), join(dir, 'a.wav'), tools)).rejects.toBeInstanceOf(InvalidMediaError)
  })
})

describe('默认的工具', () => {
  it('环境变量指定的优先，否则用 PATH 里的', () => {
    const saved = { ffmpeg: process.env.CYRANO_FFMPEG, ffprobe: process.env.CYRANO_FFPROBE }
    try {
      delete process.env.CYRANO_FFMPEG
      delete process.env.CYRANO_FFPROBE
      expect(defaultMediaTools()).toEqual({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' })
      process.env.CYRANO_FFMPEG = '/opt/ffmpeg'
      expect(defaultMediaTools().ffmpeg).toBe('/opt/ffmpeg')
    } finally {
      if (saved.ffmpeg === undefined) delete process.env.CYRANO_FFMPEG
      else process.env.CYRANO_FFMPEG = saved.ffmpeg
      if (saved.ffprobe !== undefined) process.env.CYRANO_FFPROBE = saved.ffprobe
    }
  })
})

describe('切出 WAV 的一段', () => {
  // 1000 Hz、16 位单声道，第 n 个采样的值就是 n，按值能核对切出的位置。
  function ramp(seconds: number): Buffer {
    const frames = seconds * 1000
    const data = Buffer.alloc(frames * 2)
    for (let index = 0; index < frames; index += 1) data.writeInt16LE(index, index * 2)
    const header = Buffer.alloc(44)
    header.write('RIFF', 0, 'ascii')
    header.writeUInt32LE(36 + data.length, 4)
    header.write('WAVEfmt ', 8, 'ascii')
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(1, 22)
    header.writeUInt32LE(1000, 24)
    header.writeUInt32LE(2000, 28)
    header.writeUInt16LE(2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36, 'ascii')
    header.writeUInt32LE(data.length, 40)
    return Buffer.concat([header, data])
  }

  it('切出来的是一份完整的 WAV，时长和内容都对', async () => {
    const file = join(dir, 'ramp.wav')
    writeFileSync(file, ramp(10))
    const slice = await sliceWavFile(file, 2, 3.5)
    expect(audioBufferDuration(slice)).toBeCloseTo(1.5, 3)
    expect(slice.readInt16LE(44)).toBe(2000)
    expect(slice.readInt16LE(slice.length - 2)).toBe(3499)
  })

  it('结束时间超过音频就切到末尾，整段都在音频之外则抛 InvalidMediaError', async () => {
    const file = join(dir, 'ramp.wav')
    writeFileSync(file, ramp(10))
    expect(audioBufferDuration(await sliceWavFile(file, 9, 12))).toBeCloseTo(1, 3)
    await expect(sliceWavFile(file, 11, 12)).rejects.toBeInstanceOf(InvalidMediaError)
  })

  it('不是 WAV 抛 InvalidMediaError', async () => {
    const file = join(dir, 'x.wav')
    writeFileSync(file, 'not a wav file at all')
    await expect(sliceWavFile(file, 0, 1)).rejects.toBeInstanceOf(InvalidMediaError)
  })
})
