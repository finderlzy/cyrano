// 变声声音来源在配音页上的界面：声音栏摘要，以及顶部“换声音”里的变声设置（模型、变调、上次变声的情况）。
// 变声由配音页的“生成剩下的 N 句”统一发起，这里不放按钮。
// 变声的模型和变调是整个工程的设置，不是每句的选择，所以单句位置什么也不放。
// 只给变声配音工程显示；模型列表从 RVC 自己的接口取，配音插件不知道它们。
import { useEffect, useState } from 'react'
import { rvcPitchShiftRange, type DubbingDetail, type RvcModel } from '@cyrano/shared'
import {
  ApiError,
  apiGet,
  apiPatch,
  type DubbingLineVoiceProps,
  type DubbingVoiceDefaultsProps,
  type DubbingVoiceSummaryProps,
} from '@cyrano/client-util'

function messageOf(reason: unknown): string {
  return reason instanceof ApiError || reason instanceof Error ? reason.message : String(reason)
}

function hertz(value: number | null): string {
  return value === null ? '量不出' : `${value.toFixed(1)} Hz`
}

/** 上次变声的情况：实际变调、建议值、两个音高中位数。设置变了就提示要重新变声。 */
function ConversionInfo({ dubbing }: { dubbing: DubbingDetail }) {
  const conversion = dubbing.conversion
  if (!conversion) return <p className="muted small">还没有变过声。</p>
  return (
    <div className="stack" data-testid="rvc-conversion">
      <p className="small" data-testid="rvc-conversion-summary">
        上次变声：变调 {conversion.pitchShift}，建议变调 {conversion.suggestedPitchShift ?? '无'}；
        你的声音音高 {hertz(conversion.inputPitchMedian)}，模型音高 {hertz(conversion.modelPitchMedian)}。
      </p>
      {!conversion.current ? (
        <p className="status status-warn" data-testid="rvc-conversion-outdated">
          模型或变调改过了，相关的句子需要重新生成。
        </p>
      ) : null}
    </div>
  )
}

/** 不画东西，只把变声模型名和模型数报告给声音栏。变声没有参考音频。 */
export function Summary({ dubbing, report }: DubbingVoiceSummaryProps) {
  const [models, setModels] = useState<RvcModel[]>([])
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let alive = true
    apiGet<RvcModel[]>(`/api/rvc/models?characterId=${dubbing.characterId}`)
      .then((list) => {
        if (!alive) return
        setModels(list)
        setLoaded(true)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [dubbing.characterId])
  useEffect(() => {
    if (!loaded) return
    const model = models.find((item) => item.id === dubbing.conversionModelId)
    report({ loaded: true, model: model?.name ?? null, modelCount: models.length, reference: null })
  }, [loaded, models, dubbing.conversionModelId])
  return null
}

export function Defaults({ dubbing, onChanged }: DubbingVoiceDefaultsProps) {
  const [models, setModels] = useState<RvcModel[]>([])
  const [pitch, setPitch] = useState(dubbing.pitchShift === null ? '' : String(dubbing.pitchShift))
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    apiGet<RvcModel[]>(`/api/rvc/models?characterId=${dubbing.characterId}`)
      .then((list) => alive && setModels(list))
      .catch((reason) => alive && setFailure(messageOf(reason)))
    return () => {
      alive = false
    }
  }, [dubbing.characterId])
  useEffect(() => {
    setPitch(dubbing.pitchShift === null ? '' : String(dubbing.pitchShift))
  }, [dubbing.pitchShift])

  if (dubbing.kind !== 'voice') return null

  const update = async (patch: { conversionModelId?: number | null; pitchShift?: number | null }) => {
    setBusy(true)
    setFailure(null)
    try {
      await apiPatch(`/api/dubbings/${dubbing.id}`, patch)
      onChanged()
    } catch (reason) {
      setFailure(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const savePitch = () => {
    const trimmed = pitch.trim()
    const value = trimmed === '' ? null : Number(trimmed)
    if (value !== null && !Number.isInteger(value)) {
      setFailure('变调必须是整数（半音），或者留空表示自动')
      return
    }
    if (value === dubbing.pitchShift) return
    void update({ pitchShift: value })
  }

  return (
    <div className="stack" data-testid="rvc-settings">
      <div className="between">
        <div className="dub-set-title">变声设置</div>
        <span className="muted small">用你自己的录音变成角色的声音。</span>
      </div>
      <div className="row-wrap">
        <label className="field">
          变声模型
          <select
            className="input select"
            value={dubbing.conversionModelId ?? ''}
            data-testid="rvc-model"
            onChange={(event) => void update({ conversionModelId: event.target.value ? Number(event.target.value) : null })}
          >
            <option value="">不指定</option>
            {dubbing.conversionModelId !== null && !models.some((model) => model.id === dubbing.conversionModelId) ? (
              <option value={dubbing.conversionModelId}>已不存在的模型 #{dubbing.conversionModelId}</option>
            ) : null}
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          变调（半音，留空为自动）
          <input
            className="input"
            style={{ width: 120 }}
            type="number"
            min={rvcPitchShiftRange.min}
            max={rvcPitchShiftRange.max}
            step={1}
            value={pitch}
            placeholder="自动"
            data-testid="rvc-pitch"
            onChange={(event) => setPitch(event.target.value)}
            onBlur={savePitch}
            onKeyDown={(event) => {
              if (event.key === 'Enter') savePitch()
            }}
          />
        </label>
        {busy ? <span className="muted small">保存中…</span> : null}
      </div>
      <ConversionInfo dubbing={dubbing} />
      {failure ? (
        <div className="notice notice-error" data-testid="rvc-error">
          {failure}
        </div>
      ) : null}
      {models.length === 0 ? <p className="muted small">这个角色还没有变声模型，先到角色页训练或导入。</p> : null}
    </div>
  )
}

export function Line(_props: DubbingLineVoiceProps) {
  return null
}
