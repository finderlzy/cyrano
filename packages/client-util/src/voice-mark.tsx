// 出声方式的小标记：变声、TTS、静音各有固定的图标和颜色，凡是出现的地方都长一个样。
// 颜色和形状见页面草图；这里只给结构，具体样式在 .voice-mark 一族类名里。
import { voiceMarkLabel, type VoiceMarkKind } from './model-view'

const icons: Record<VoiceMarkKind, string> = {
  // 声波
  conversion: 'M2 8h2l1.5-4 3 8 2-6 1.5 2H14',
  // 喇叭加声音
  tts: 'M3 6v4h2.5L9 12.5v-9L5.5 6H3zm8.5-.5a3.2 3.2 0 0 1 0 5M13 4a5.5 5.5 0 0 1 0 8',
  // 喇叭加斜线
  mute: 'M3 6v4h2.5L9 12.5v-9L5.5 6H3zm8 0 4 4m0-4-4 4',
}

export function VoiceMark({ kind, count }: { kind: VoiceMarkKind; count?: number }) {
  return (
    <span className={`voice-mark voice-mark-${kind}`} data-testid={`voice-mark-${kind}`}>
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={icons[kind]} />
      </svg>
      {voiceMarkLabel(kind)}
      {count === undefined ? null : <span className="voice-mark-count">{count}</span>}
    </span>
  )
}
