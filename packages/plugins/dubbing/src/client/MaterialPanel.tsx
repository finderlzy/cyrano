// 左栏：材料在上，工程统计在下。
// 材料随工程不同：视频是播放器，音频是波形，文稿是原文；播放时跟着走，文稿高亮正在念的那句。
// 播放的是原视频（静音）加服务端从同一时间点混好的原音轨和配音；拖动或跳转后配音跟着重新对位。
import { useEffect, useRef, useState } from 'react'
import { VoiceMark } from '@cyrano/client-util'
import type { DubbingDetail, DubbingLine, VoiceCategory } from '@cyrano/shared'
import { ApiError } from '@cyrano/client-util'
import { lineAt, lineCounts, voiceMarkKind } from './page-view'
import { Icon } from './icons'
import { clockTime, messageOf } from './view'

const PREVIEW_SECONDS = 120

/** 播放状态：当前位置（秒）、在不在播，和开始、暂停、跳转。 */
function usePlayback(dubbing: DubbingDetail) {
  const video = useRef<HTMLVideoElement>(null)
  const audio = useRef<HTMLAudioElement>(null)
  const [url, setUrl] = useState<string | null>(null)
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const origin = useRef(0)
  const request = useRef(0)
  const urlRef = useRef<string | null>(null)

  const setBlob = (next: string | null) => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = next
    setUrl(next)
  }
  useEffect(() => () => setBlob(null), [])
  useEffect(() => {
    if (!url) return
    void audio.current?.play().catch(() => undefined)
  }, [url])

  /** 从 from 秒起混一段，播放配音；有画面时画面同步从这里播。 */
  const start = async (from: number) => {
    const id = ++request.current
    setError(null)
    origin.current = from
    setPosition(from)
    try {
      const response = await fetch(`/api/dubbings/${dubbing.id}/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from, seconds: PREVIEW_SECONDS }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw body ? new ApiError(response.status, body) : new Error(`预听失败（${response.status}）`)
      }
      const blob = await response.blob()
      if (id !== request.current) return
      setBlob(URL.createObjectURL(blob))
      setPlaying(true)
    } catch (reason) {
      if (id === request.current) {
        setError(messageOf(reason))
        setPlaying(false)
        video.current?.pause()
      }
    }
  }

  const stop = () => {
    request.current += 1
    audio.current?.pause()
    video.current?.pause()
    setPlaying(false)
  }

  /** 播放键：有画面时交给视频（它的 play 事件会来这里），没有画面直接从当前位置播。 */
  const toggle = () => {
    if (playing) return stop()
    if (video.current) {
      void video.current.play().catch(() => undefined)
      return
    }
    void start(position >= dubbing.duration ? 0 : position)
  }

  const seek = (to: number) => {
    const clamped = Math.max(0, Math.min(dubbing.duration, to))
    setPosition(clamped)
    if (video.current) video.current.currentTime = clamped
    if (playing) void start(clamped)
  }

  return { video, audio, url, position, setPosition, playing, setPlaying, error, origin, start, stop, toggle, seek }
}

/** 音频材料的波形：整段取回来解码，画成一排竖条；解码不了就只显示播放条。 */
function Waveform({ dubbing, position, onSeek }: { dubbing: DubbingDetail; position: number; onSeek(to: number): void }) {
  const [peaks, setPeaks] = useState<number[] | null>(null)
  useEffect(() => {
    let alive = true
    const BINS = 240
    ;(async () => {
      try {
        const response = await fetch(`/api/dubbings/${dubbing.id}/material`)
        const context = new AudioContext()
        const decoded = await context.decodeAudioData(await response.arrayBuffer())
        void context.close()
        const data = decoded.getChannelData(0)
        const size = Math.max(1, Math.floor(data.length / BINS))
        const bins: number[] = []
        for (let index = 0; index < BINS; index += 1) {
          let max = 0
          for (let at = index * size; at < Math.min(data.length, (index + 1) * size); at += Math.max(1, Math.floor(size / 32))) {
            max = Math.max(max, Math.abs(data[at]!))
          }
          bins.push(max)
        }
        const top = Math.max(...bins, 0.001)
        if (alive) setPeaks(bins.map((value) => value / top))
      } catch {
        if (alive) setPeaks([])
      }
    })()
    return () => {
      alive = false
    }
  }, [dubbing.id])
  const ratio = dubbing.duration > 0 ? Math.min(1, position / dubbing.duration) : 0
  return (
    <div
      className="dub-wave"
      data-testid="dubbing-waveform"
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect()
        onSeek(((event.clientX - box.left) / box.width) * dubbing.duration)
      }}
    >
      {peaks === null ? <span className="muted small">正在画波形…</span> : null}
      {peaks && peaks.length === 0 ? <span className="muted small">波形画不出来，仍可以播放。</span> : null}
      {peaks?.map((value, index) => (
        <i key={index} style={{ height: `${Math.max(6, value * 100)}%` }} />
      ))}
      <b className="dub-playhead" style={{ left: `${ratio * 100}%` }} />
    </div>
  )
}

export function MaterialPanel({
  dubbing,
  lines,
  onPlaying,
}: {
  dubbing: DubbingDetail
  lines: DubbingLine[]
  /** 正在念的那一句变了（跟着播放），让台词表高亮它。 */
  onPlaying(lineId: number | null): void
}) {
  const player = usePlayback(dubbing)
  const current = lineAt(lines, player.position)
  useEffect(() => onPlaying(current), [current])
  useEffect(() => () => onPlaying(null), [])

  const counts = lineCounts(lines)
  const overlap = dubbing.overlapCount
  const categories: VoiceCategory[] = ['convert', 'tts', 'silent']

  return (
    <div className="dub-left">
      <div className="dub-material" data-testid="dubbing-material">
        {dubbing.hasVideo ? (
          <video
            ref={player.video}
            className="dub-video"
            muted
            controls
            preload="metadata"
            src={`/api/dubbings/${dubbing.id}/material`}
            data-testid="dubbing-video"
            onPlay={() => {
              if (!player.playing || Math.abs(player.origin.current - (player.video.current?.currentTime ?? 0)) > 1) void player.start(player.video.current?.currentTime ?? 0)
            }}
            onPause={() => player.stop()}
            onSeeked={() => {
              if (player.playing) void player.start(player.video.current?.currentTime ?? 0)
            }}
            onTimeUpdate={() => player.setPosition(player.video.current?.currentTime ?? 0)}
            onEnded={() => player.stop()}
          />
        ) : dubbing.material === 'script' ? (
          <div className="dub-script" data-testid="dubbing-script">
            {lines.map((line) => (
              <span key={line.id} data-testid={`script-line-${line.id}`} className={line.id === current ? 'dub-script-on' : undefined} data-playing={line.id === current ? '1' : undefined}>
                {line.text}
              </span>
            ))}
          </div>
        ) : (
          <Waveform dubbing={dubbing} position={player.position} onSeek={player.seek} />
        )}
        <audio ref={player.audio} src={player.url ?? undefined} data-testid="preview-audio" onTimeUpdate={() => {
          if (!dubbing.hasVideo) player.setPosition(player.origin.current + (player.audio.current?.currentTime ?? 0))
        }} onEnded={() => {
          // 混好的一段放完了：有画面且还在播就接着从这里混下一段，否则停下。
          if (dubbing.hasVideo && player.video.current && !player.video.current.paused) void player.start(player.video.current.currentTime)
          else player.stop()
        }} />
        <div className="dub-ctl">
          <button type="button" className="button dub-ctl-btn" data-testid="preview-start" onClick={player.toggle}>
            <Icon name="play" />
            {player.playing ? '暂停' : '预听配音'}
          </button>
          {!dubbing.hasVideo ? (
            <input
              type="range"
              className="dub-seek"
              min={0}
              max={Math.max(1, dubbing.duration)}
              step={0.1}
              value={player.position}
              data-testid="preview-seek"
              onChange={(event) => player.seek(Number(event.target.value))}
            />
          ) : null}
          <span className="muted small" data-testid="preview-status">
            {clockTime(player.position)} / {clockTime(dubbing.duration)}
          </span>
        </div>
        {player.error ? (
          <div className="notice notice-error" data-testid="preview-error">
            {player.error}
          </div>
        ) : null}
      </div>

      <div className="dub-stats" data-testid="dubbing-stats">
        <div className="dub-stats-title">工程统计</div>
        {dubbing.material === 'script' ? (
          <div className="dub-stat">
            <span>字数</span>
            <b data-testid="stat-chars">{dubbing.stats.charCount} 字</b>
          </div>
        ) : null}
        <div className="dub-stat">
          <span>台词</span>
          <b data-testid="stat-lines">{dubbing.stats.lineCount} 句</b>
        </div>
        <div className="dub-stat">
          <span>{dubbing.material === 'script' ? '预计总时长' : '总时长'}</span>
          <b data-testid="stat-duration">{clockTime(dubbing.stats.duration)}</b>
        </div>
        <hr />
        <div className="dub-stat">
          <span>已生成</span>
          <b data-testid="stat-ready">{counts.ready}</b>
        </div>
        <div className="dub-stat">
          <span>需重做</span>
          <b data-testid="stat-redo">{counts.redo}</b>
        </div>
        <div className="dub-stat">
          <span>出错</span>
          <b data-testid="stat-failed" className={counts.failed ? 'dub-bad' : undefined}>
            {counts.failed}
          </b>
        </div>
        <div className="dub-stat">
          <span>未生成</span>
          <b data-testid="stat-pending">{counts.pending}</b>
        </div>
        <hr />
        {categories
          .filter((category) => dubbing.stats.voices[category] > 0 || dubbing.voiceCategories.some((item) => item.category === category))
          .map((category) => (
            <div className="dub-stat" key={category}>
              <span>
                <VoiceMark kind={voiceMarkKind(category)} />
              </span>
              <b data-testid={`stat-voice-${category}`}>{dubbing.stats.voices[category]}</b>
            </div>
          ))}
        <hr />
        <div className="dub-stat">
          <span>重叠句</span>
          <b data-testid="stat-overlap" className={overlap ? 'dub-bad' : undefined}>
            {overlap ? `${overlap} 句` : '无'}
          </b>
        </div>
      </div>
    </div>
  )
}
