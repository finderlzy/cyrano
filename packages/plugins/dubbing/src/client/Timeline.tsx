// 时间轴：辅助用，只用来对位置。默认收成一条细条，每句一小段，重叠的标红；
// 展开后是有名字的轨道（原声、配音），重叠的两句留在同一行，只把重叠的那一段标红，不上下错开。
// 开始时间固定，往左右拖配音轨上的一块只改位置；变声的句子位置跟着原声，不能拖。
import { useRef, useState, type PointerEvent } from 'react'
import type { DubbingDetail, DubbingLine } from '@cyrano/shared'
import { dubExtent, overlapSegments } from './page-view'
import { Icon } from './icons'
import { barStyle, clockTime, draggedStart } from './view'

interface Drag {
  id: number
  delta: number
}

export function Timeline({
  dubbing,
  lines,
  fixedLines,
  disabled,
  selectedId,
  onSelect,
  onMove,
}: {
  dubbing: DubbingDetail
  lines: DubbingLine[]
  /** 位置跟着原声、不能拖的句子。 */
  fixedLines: Set<number>
  disabled: boolean
  selectedId: number | null
  onSelect(id: number): void
  onMove(id: number, start: number): void
}) {
  const [open, setOpen] = useState(false)
  const lane = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; origin: number; startX: number } | null>(null)
  const [current, setCurrent] = useState<Drag | null>(null)

  const segments = overlapSegments(lines)
  const duration = Math.max(dubbing.duration, ...lines.map((line) => dubExtent(line).end), 1)
  const width = `${Math.min(16000, Math.max(900, duration * 10))}px`
  const hasOriginal = dubbing.material !== 'script'
  const ticks = Array.from({ length: Math.floor(duration / 5) + 1 }, (_, index) => index * 5)

  const finish = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current
    drag.current = null
    setCurrent(null)
    if (!active || Math.abs(event.clientX - active.startX) < 3) return
    onMove(active.id, draggedStart(active.origin, event.clientX - active.startX, lane.current?.clientWidth ?? 0, duration))
  }

  return (
    <div className="dub-timeline" data-testid="dubbing-timeline">
      <div className="dub-tl-head">
        <span className="dub-tl-title">时间轴</span>
        {open ? (
          <span className="muted small">
            {clockTime(0)} – {clockTime(duration)}
          </span>
        ) : (
          <div className="dub-strip" data-testid="timeline-strip">
            {lines.map((line) => {
              const extent = dubExtent(line)
              return <i key={line.id} style={barStyle(extent, duration)} className={segments.some((s) => s.lineId === line.id || s.nextLineId === line.id) ? 'dub-strip-x' : undefined} />
            })}
          </div>
        )}
        {segments.length ? (
          <span className="dub-bad small" data-testid="timeline-overlap-count">
            {segments.length} 处重叠
          </span>
        ) : null}
        <button type="button" className="button dub-small" data-testid="timeline-toggle" onClick={() => setOpen((value) => !value)}>
          {open ? '收起' : '展开'}
          <Icon name={open ? 'up' : 'down'} size={12} />
        </button>
      </div>

      {open ? (
        <div className="dub-tl-full">
          <div className="dub-tl-scroll">
            <div style={{ width }}>
              <div className="dub-ruler">
                {ticks.map((tick) => (
                  <span key={tick} style={{ left: `${(tick / duration) * 100}%` }}>
                    {clockTime(tick)}
                  </span>
                ))}
              </div>
              {hasOriginal ? (
                <div className="dub-track" data-testid="timeline-track-orig">
                  <span className="dub-track-name">原声</span>
                  <div className="dub-lane">
                    {lines.map((line) => (
                      <div key={line.id} className="dub-blk-orig" style={barStyle(line, duration)} data-testid={`timeline-orig-${line.id}`} title={line.text}>
                        {line.index + 1}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="dub-track" data-testid="timeline-track-dub">
                <span className="dub-track-name">配音</span>
                <div className="dub-lane" ref={lane}>
                  {lines.map((line) => {
                    const extent = dubExtent(line)
                    const fixed = fixedLines.has(line.id)
                    const offset = current?.id === line.id ? current.delta : 0
                    return (
                      <button
                        key={line.id}
                        type="button"
                        className={`dub-blk-dub dub-blk-${line.state}${line.audioDuration === null ? ' dub-blk-todo' : ''}${line.id === selectedId ? ' dub-blk-sel' : ''}${fixed || disabled ? ' dub-blk-fixed' : ''}`}
                        style={{ ...barStyle(extent, duration), transform: `translateX(${offset}px)` }}
                        title={`第 ${line.index + 1} 句 · ${clockTime(line.start)} – ${clockTime(extent.end)}${fixed ? ' · 位置跟着原声' : ''}`}
                        data-testid={`timeline-dub-${line.id}`}
                        onClick={() => onSelect(line.id)}
                        onPointerDown={(event) => {
                          if (event.button !== 0 || fixed || disabled) return
                          event.currentTarget.setPointerCapture(event.pointerId)
                          drag.current = { id: line.id, origin: line.start, startX: event.clientX }
                          setCurrent({ id: line.id, delta: 0 })
                        }}
                        onPointerMove={(event) => {
                          const active = drag.current
                          if (active && active.id === line.id) setCurrent({ id: line.id, delta: event.clientX - active.startX })
                        }}
                        onPointerUp={finish}
                        onPointerCancel={() => {
                          drag.current = null
                          setCurrent(null)
                        }}
                      >
                        {line.index + 1}
                      </button>
                    )
                  })}
                  {segments.map((segment) => (
                    <i
                      key={segment.lineId}
                      className="dub-ov"
                      style={barStyle(segment, duration)}
                      title="这一段重叠了"
                      data-testid={`timeline-overlap-${segment.lineId}`}
                    />
                  ))}
                </div>
              </div>
            </div>
          </div>
          <p className="muted small">拖配音轨上的一块改开始时间，结束时间跟着平移，不自动顺延；红色的是重叠的那一段。</p>
        </div>
      ) : null}
    </div>
  )
}
