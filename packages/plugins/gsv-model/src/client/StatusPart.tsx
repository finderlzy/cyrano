// 角色列表里的小状态：这个角色有几个 TTS 模型。
import { useEffect, useState } from 'react'
import type { VoiceModel } from '@cyrano/shared'
import { VoiceMark, apiGet, type StatusPartProps } from '@cyrano/client-util'

export function TtsStatusPart({ character, revision, report }: StatusPartProps) {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    let alive = true
    apiGet<VoiceModel[]>(`/api/gsv/models?characterId=${character.id}`)
      .then((list) => alive && setCount(list.length))
      .catch(() => alive && setCount(0))
    return () => {
      alive = false
    }
  }, [character.id, revision])
  useEffect(() => {
    if (count !== null) report(count ? <VoiceMark kind="tts" count={count} /> : null)
  }, [count])
  return null
}
