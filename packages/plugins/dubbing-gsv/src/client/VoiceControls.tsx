// TTS 声音来源在配音页上的界面：声音栏摘要、顶部“换声音”里的工程默认模型和参考音频，逐句面板里选了 TTS 才出现的模型、参考音频、语速。
// 模型和参考音频的列表仍从 GSV 自己的接口取，配音插件不知道它们；界面上只说“模型”“参考音频”，不出现引擎名。
// 改了模型、参考音频都不自动补合成，由配音页的“生成剩下的 N 句”统一做。
import { useEffect, useRef, useState } from 'react'
import { ttsSpeedRange, type InferenceParam, type Reference, type VoiceModel } from '@cyrano/shared'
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

function useOptions(characterId: number): { models: VoiceModel[]; references: Reference[]; loaded: boolean; error: string | null } {
  const [models, setModels] = useState<VoiceModel[]>([])
  const [references, setReferences] = useState<Reference[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    setLoaded(false)
    Promise.all([
      apiGet<VoiceModel[]>(`/api/gsv/models?characterId=${characterId}`),
      apiGet<Reference[]>(`/api/gsv/references?characterId=${characterId}`),
    ])
      .then(([modelList, referenceList]) => {
        if (!alive) return
        setModels(modelList)
        setReferences(referenceList)
        setLoaded(true)
      })
      .catch((reason) => alive && setError(messageOf(reason)))
    return () => {
      alive = false
    }
  }, [characterId])
  return { models, references, loaded, error }
}

function referenceLabel(reference: Reference): string {
  const text = reference.text.length > 18 ? `${reference.text.slice(0, 18)}…` : reference.text
  return `${text}（${reference.duration.toFixed(1)} 秒）`
}

/** 声音栏小字：优先用备注，没有备注就用参考文本前十几个字。 */
function referenceExcerpt(reference: Reference): string {
  const note = reference.note.trim()
  if (note) return note
  const text = reference.text.trim()
  return text.length > 14 ? `${text.slice(0, 14)}…` : text
}

/** 不画东西，只把模型名、模型数和参考音频说明报告给声音栏。 */
export function Summary({ dubbing, report }: DubbingVoiceSummaryProps) {
  const { models, references, loaded } = useOptions(dubbing.characterId)
  useEffect(() => {
    if (!loaded) return
    const model = models.find((item) => item.id === dubbing.modelId)
    const reference = references.find((item) => item.id === dubbing.referenceId)
    report({
      loaded: true,
      model: model?.name ?? null,
      modelCount: models.length,
      reference: reference ? referenceExcerpt(reference) : null,
    })
  }, [loaded, models, references, dubbing.modelId, dubbing.referenceId])
  return null
}

/** 语速插件开着时才有这个参数；关掉它，语速控件随之消失。 */
function useSpeedParam(): InferenceParam | null {
  const [param, setParam] = useState<InferenceParam | null>(null)
  useEffect(() => {
    let alive = true
    apiGet<InferenceParam[]>('/api/gsv/inferences/params')
      .then((list) => alive && setParam(list.find((item) => item.name === 'speed') ?? null))
      .catch(() => alive && setParam(null))
    return () => {
      alive = false
    }
  }, [])
  return param
}

export function Defaults({ dubbing, onChanged }: DubbingVoiceDefaultsProps) {
  const { models, references, error } = useOptions(dubbing.characterId)
  const [failure, setFailure] = useState<string | null>(null)

  const update = async (patch: { modelId?: number | null; referenceId?: number | null }) => {
    setFailure(null)
    try {
      await apiPatch(`/api/dubbings/${dubbing.id}`, patch)
      onChanged()
    } catch (reason) {
      setFailure(messageOf(reason))
    }
  }

  return (
    <div className="stack" data-testid="dubbing-defaults">
      <div className="dub-set-title">TTS 的默认声音</div>
      <div className="row-wrap">
        <label className="field">
          模型
          <select
            className="input select"
            value={dubbing.modelId ?? ''}
            data-testid="dubbing-default-model"
            onChange={(event) => void update({ modelId: event.target.value ? Number(event.target.value) : null })}
          >
            <option value="">不指定</option>
            {dubbing.modelId !== null && !models.some((model) => model.id === dubbing.modelId) ? (
              <option value={dubbing.modelId}>已不存在的模型 #{dubbing.modelId}</option>
            ) : null}
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name}（{model.version}）
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          参考音频
          <select
            className="input select"
            value={dubbing.referenceId ?? ''}
            data-testid="dubbing-default-reference"
            onChange={(event) => void update({ referenceId: event.target.value ? Number(event.target.value) : null })}
          >
            <option value="">不指定</option>
            {dubbing.referenceId !== null && !references.some((reference) => reference.id === dubbing.referenceId) ? (
              <option value={dubbing.referenceId}>已不存在的参考音频 #{dubbing.referenceId}</option>
            ) : null}
            {references.map((reference) => (
              <option key={reference.id} value={reference.id}>
                {referenceLabel(reference)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error ?? failure ? <div className="notice notice-error">{error ?? failure}</div> : null}
      {models.length === 0 || references.length === 0 ? (
        <p className="muted small">
          这个角色还没有{models.length === 0 ? '模型' : ''}
          {models.length === 0 && references.length === 0 ? '和' : ''}
          {references.length === 0 ? '参考音频' : ''}，先到角色页准备。
        </p>
      ) : null}
    </div>
  )
}

export function Line({ dubbing, line, onChanged, disabled }: DubbingLineVoiceProps) {
  const { models, references, error } = useOptions(dubbing.characterId)
  const speedParam = useSpeedParam()
  const [failure, setFailure] = useState<string | null>(null)
  const [speed, setSpeed] = useState(String(dubbing.speed ?? ttsSpeedRange.default))
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setSpeed(String(dubbing.speed ?? ttsSpeedRange.default))
  }, [dubbing.speed])
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  const update = async (patch: { modelId?: number | null; referenceId?: number | null }) => {
    setFailure(null)
    try {
      await apiPatch(`/api/dubbings/${dubbing.id}/lines/${line.id}`, { ...patch, regenerate: false })
      onChanged()
    } catch (reason) {
      setFailure(messageOf(reason))
    }
  }

  // 语速是整个工程共用的，停一下再存，免得每敲一个字发一次请求。
  const changeSpeed = (raw: string) => {
    setSpeed(raw)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(async () => {
      const value = Number(raw)
      if (!Number.isFinite(value) || value < ttsSpeedRange.min || value > ttsSpeedRange.max) return
      try {
        setFailure(null)
        await apiPatch(`/api/dubbings/${dubbing.id}`, { speed: value })
        onChanged()
      } catch (reason) {
        setFailure(messageOf(reason))
      }
    }, 350)
  }

  const defaultModel = models.find((model) => model.id === dubbing.modelId)
  const defaultReference = references.find((reference) => reference.id === dubbing.referenceId)

  return (
    <div className="stack" data-testid={`line-voice-controls-${line.id}`}>
      <label className="field">
        模型
        <select
          className="input select"
          value={line.modelId ?? ''}
          disabled={disabled}
          data-testid="line-model"
          onChange={(event) => void update({ modelId: event.target.value ? Number(event.target.value) : null })}
        >
          <option value="">{defaultModel ? `${defaultModel.name}（默认）` : '跟随工程默认'}</option>
          {line.modelId !== null && !models.some((model) => model.id === line.modelId) ? (
            <option value={line.modelId}>已不存在的模型 #{line.modelId}</option>
          ) : null}
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.name}（{model.version}）
            </option>
          ))}
        </select>
      </label>
      <div className="dub-two">
        <label className="field">
          参考音频
          <select
            className="input select"
            value={line.referenceId ?? ''}
            disabled={disabled}
            data-testid="line-reference"
            onChange={(event) => void update({ referenceId: event.target.value ? Number(event.target.value) : null })}
          >
            <option value="">{defaultReference ? `${referenceLabel(defaultReference)}（默认）` : '跟随工程默认'}</option>
            {line.referenceId !== null && !references.some((reference) => reference.id === line.referenceId) ? (
              <option value={line.referenceId}>已不存在的参考音频 #{line.referenceId}</option>
            ) : null}
            {references.map((reference) => (
              <option key={reference.id} value={reference.id}>
                {referenceLabel(reference)}
              </option>
            ))}
          </select>
        </label>
        {speedParam ? (
          <label className="field">
            语速
            <input
              className="input"
              type="number"
              min={speedParam.min}
              max={speedParam.max}
              step={speedParam.step}
              value={speed}
              disabled={disabled}
              data-testid="line-speed"
              onChange={(event) => changeSpeed(event.target.value)}
            />
          </label>
        ) : null}
      </div>
      {speedParam ? <p className="muted small">语速整个工程共用，改了只影响之后生成的句子。</p> : null}
      {error ?? failure ? <div className="notice notice-error">{error ?? failure}</div> : null}
    </div>
  )
}
