// 模型这一步最下面的试听：两张卡片共用一块。
// TTS 和变声都有模型时先选用哪个，只有一种有模型就只显示它；用哪个模型、哪条参考音频写一行小字，点“换”再展开选择。
import { useEffect, useState } from 'react'
import type { Character, RvcModel, VoiceModel } from '@cyrano/shared'
import {
  EngineSlot,
  apiGet,
  type CharacterSlots,
  type CharacterStepId,
  type EngineId,
  type ListenRequest,
} from '@cyrano/client-util'
import { messageOf } from './view'

type Kind = 'tts' | 'conversion'

export function ModelTrial({
  character,
  revision,
  changed,
  slots,
  listen,
  goTo,
  requestListen,
  listenRequest,
}: {
  character: Character
  revision: number
  changed(): void
  slots: CharacterSlots
  listen: Record<EngineId, ListenRequest | null>
  goTo(step: CharacterStepId): void
  requestListen(engine: EngineId, modelId: number): void
  listenRequest(engine: EngineId): ListenRequest | null
}) {
  const [counts, setCounts] = useState<{ tts: number; conversion: number } | null>(null)
  const [kind, setKind] = useState<Kind | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setError(null)
    Promise.all([
      apiGet<VoiceModel[]>(`/api/gsv/models?characterId=${character.id}`).catch(() => []),
      apiGet<RvcModel[]>(`/api/rvc/models?characterId=${character.id}`).catch(() => []),
    ])
      .then(([gsv, rvc]) => alive && setCounts({ tts: gsv.length, conversion: rvc.length }))
      .catch((reason) => alive && setError(messageOf(reason)))
    return () => {
      alive = false
    }
  }, [character.id, revision])

  const hasTts = (counts?.tts ?? 0) > 0
  const hasConversion = (counts?.conversion ?? 0) > 0

  // 模型增减后校正选择：一种有模型就选它，两种都有默认 TTS，都没有就空着。
  useEffect(() => {
    if (!counts) return
    setKind((old) => {
      if (!hasTts && !hasConversion) return null
      if (old === 'tts' && hasTts) return old
      if (old === 'conversion' && hasConversion) return old
      return hasTts ? 'tts' : 'conversion'
    })
  }, [counts])

  // 点了某张模型表里的“试听”：切到对应的引擎。
  useEffect(() => {
    if (listen.gsv) setKind('tts')
  }, [listen.gsv?.nonce])
  useEffect(() => {
    if (listen.rvc) setKind('conversion')
  }, [listen.rvc?.nonce])

  // 选中的引擎暂时没有模型时，先显示有的那一种，避免闪一下空的试用区。
  const shown = kind === 'tts' && hasTts ? 'tts' : kind === 'conversion' && hasConversion ? 'conversion' : hasTts ? 'tts' : hasConversion ? 'conversion' : null
  const area = {
    character,
    revision,
    changed,
    goTo,
    requestListen,
    listenRequest,
    listen: shown === 'tts' ? listen.gsv : listen.rvc,
  }

  return (
    <section className="char-trial" data-testid="character-trial">
      <div className="char-trial-head">
        <h3>试听</h3>
        {hasTts && hasConversion ? (
          <div className="char-seg" data-testid="trial-kind">
            <button type="button" className={kind === 'tts' ? 'char-seg-on' : undefined} data-testid="trial-kind-tts" onClick={() => setKind('tts')}>
              TTS 合成
            </button>
            <button
              type="button"
              className={kind === 'conversion' ? 'char-seg-on' : undefined}
              data-testid="trial-kind-conversion"
              onClick={() => setKind('conversion')}
            >
              变声
            </button>
          </div>
        ) : null}
      </div>
      {error ? <div className="notice notice-error">{error}</div> : null}
      {counts === null ? (
        <p className="muted small" data-testid="trial-loading">
          加载中…
        </p>
      ) : shown === null ? (
        <p className="muted small" data-testid="trial-no-model">
          先训练或导入一个模型，就能在这里试听。
        </p>
      ) : shown === 'tts' ? (
        <EngineSlot slots={slots} slot="model.gsv.trial" {...area} />
      ) : (
        <EngineSlot slots={slots} slot="model.rvc.trial" {...area} />
      )}
    </section>
  )
}
