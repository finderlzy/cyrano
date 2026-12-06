import { describe, expect, it } from 'vitest'
import { dubTrackArgs, ffmpegProgress, previewArgs, videoMixArgs } from '../../src/mix'

describe('配音音轨', () => {
  it('几百句也只拼一条 ffmpeg 命令，统一 48 kHz 双声道', () => {
    const lines = Array.from({ length: 300 }, (_, index) => ({
      start: index * 2,
      duration: 1.5,
      file: `/data/lines/${index}.wav`,
    }))
    const args = dubTrackArgs({ duration: 600, lines, output: '/data/audio.wav' })
    expect(args.filter((item) => item === '-i')).toHaveLength(301)
    expect(args).toContain('anullsrc=r=48000:cl=stereo')
    expect(args).toContain('-c:a')
    expect(args).toContain('48000')
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('adelay=4000:all=1')
    expect(args.at(-1)).toBe('/data/audio.wav')
  })

  it('没有台词时就是一段静音', () => {
    const args = dubTrackArgs({ duration: 12, lines: [], output: 'audio.wav' })
    expect(args).toContain('anullsrc=r=48000:cl=stereo')
    expect(args[args.indexOf('-map') + 1]).toBe('[base]')
  })
})

describe('成片', () => {
  it('画面直接复制，不重新编码', () => {
    const args = videoMixArgs({
      video: 'in.mp4',
      dubTrack: 'dub.wav',
      duration: 60,
      hasAudio: true,
      originalVolume: 0.4,
      output: 'out.mp4',
    })
    const videoCodec = args[args.indexOf('-c:v') + 1]
    expect(videoCodec).toBe('copy')
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('volume=0.400')
  })

  it('原视频没有声音时只放配音', () => {
    const args = videoMixArgs({
      video: 'in.mp4',
      dubTrack: 'dub.wav',
      duration: 60,
      hasAudio: false,
      originalVolume: 1,
      output: 'out.mp4',
    })
    expect(args).not.toContain('-filter_complex')
    expect(args[args.indexOf('-map') + 1]).toBe('0:v:0')
  })
})

describe('预听', () => {
  it('从中间接上跨过开始点的句子', () => {
    const args = previewArgs({
      video: 'in.mp4',
      lines: [
        { start: 5, duration: 4, file: 'a.wav' },
        { start: 12, duration: 2, file: 'b.wav' },
      ],
      from: 6,
      seconds: 30,
      duration: 60,
      hasAudio: true,
      output: 'preview.wav',
    })
    const filter = args[args.indexOf('-filter_complex') + 1]
    expect(filter).toContain('atrim=start=1.000')
    expect(filter).toContain('adelay=6000:all=1')
    expect(args).toContain('-ss')
  })
})

describe('ffmpeg 进度', () => {
  it('认 out_time 的两种写法', () => {
    expect(ffmpegProgress('out_time_us=5000000', 10)).toBe(0.5)
    expect(ffmpegProgress('out_time_ms=2500000', 10)).toBe(0.25)
    expect(ffmpegProgress('out_time=00:00:02.500000', 10)).toBe(0.25)
    expect(ffmpegProgress('frame=12', 10)).toBeNull()
    expect(ffmpegProgress('out_time_us=5000000', 0)).toBeNull()
  })
})
