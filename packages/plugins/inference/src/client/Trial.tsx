// 试用区（TTS）：输入一句话，用选好的模型和参考音频合成并试听。原来的推理页就是这个。
// 点了模型表某一行的“试听”，就用那个模型把当前这句话（没写就用例句）合成一遍。
// 参数面板按后端列出的参数画，调参插件放了控件就用它的，没放就用通用的滑块。
import { useEffect, useRef, useState } from 'react'
import { inferenceLanguages, type Inference, type InferenceLanguage, type InferenceParam, type Reference, type VoiceModel } from '@cyrano/shared'
import {
  TaskProgress,
  apiGet,
  apiRequest,
  useTask,
  type EngineAreaProps,
  type InferenceParamControlProps,
  type InferenceParamControls,
  ComputeHintView,
  useComputeHint,
} from '@cyrano/client-util'
import { formatParamValue, inferenceLanguageLabel, messageOf, requestParams, trialModelChoice, trialSentence } from './view'

export function Trial({ controls, character, revision, listen }: EngineAreaProps & { controls: InferenceParamControls }) {
  const [models, setModels] = useState<VoiceModel[]>([])
  const [references, setReferences] = useState<Reference[]>([])
  const [params, setParams] = useState<InferenceParam[]>([])
  const [last, setLast] = useState<{ modelId: number | null; referenceId: number | null }>({ modelId: null, referenceId: null })
  const [modelId, setModelId] = useState<number | null>(null)
  const [referenceId, setReferenceId] = useState<number | null>(null)
  const [text, setText] = useState('')
  // 例句和发音语言默认跟角色的素材语言走；配别的语言的台词时可以改。
  const [language, setLanguage] = useState<InferenceLanguage>(character.language)
  const [values, setValues] = useState<Record<string, number>>({})
  const [current, setCurrent] = useState<Inference | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const compute = useComputeHint()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    Promise.all([
      apiGet<VoiceModel[]>(`/api/gsv/models?characterId=${character.id}`),
      apiGet<Reference[]>(`/api/gsv/references?characterId=${character.id}`),
      apiGet<{ modelId: number | null; referenceId: number | null }>(`/api/gsv/last-used?characterId=${character.id}`),
      apiGet<InferenceParam[]>('/api/gsv/inferences/params'),
    ])
      .then(([modelList, referenceList, lastUsed, declared]) => {
        if (!alive.current) return
        setModels(modelList)
        setReferences(referenceList)
        setLast(lastUsed)
        setParams(declared)
        setLoaded(true)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [character.id, revision])

  // 换角色时发音语言回到这个角色的素材语言。
  useEffect(() => {
    setLanguage(character.language)
  }, [character.id])

  // 模型和参考音频的选择：已选的还在就不动，不在了就重新选。
  useEffect(() => {
    setModelId((old) => (old !== null && models.some((item) => item.id === old) ? old : trialModelChoice(models, null, last.modelId)))
    setReferenceId((old) =>
      old !== null && references.some((item) => item.id === old)
        ? old
        : references.some((item) => item.id === last.referenceId)
          ? last.referenceId
          : (references[0]?.id ?? null),
    )
  }, [models, references, last])

  const submit = async (useModel: number | null) => {
    if (useModel === null || referenceId === null) return
    setBusy(true)
    setError(null)
    try {
      const record = await apiRequest<Inference>('/api/gsv/inferences', {
        method: 'POST',
        body: JSON.stringify({
          characterId: character.id,
          modelId: useModel,
          referenceId,
          text: text.trim() || trialSentence(language),
          language,
          params: requestParams(values, params),
        }),
      })
      if (alive.current) setCurrent(record)
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  // 点了某一行的“试听”：换成那个模型并合成一遍。
  const handled = useRef(0)
  useEffect(() => {
    if (!listen || listen.nonce === handled.current || !loaded) return
    handled.current = listen.nonce
    if (!models.some((item) => item.id === listen.modelId)) return
    setModelId(listen.modelId)
    if (referenceId === null) {
      setError('先到“参考音频”里登记一条参考音频，才能试听。')
      return
    }
    void submit(listen.modelId)
  }, [listen?.nonce, loaded])

  const ready = modelId !== null && referenceId !== null

  return (
    <div className="engine-trial stack" data-testid="trial-gsv">
      <div className="t">试听</div>
      {!models.length ? (
        <p className="muted small" data-testid="trial-no-model">
          有了模型就能在这里试听。
        </p>
      ) : (
        <>
          {!references.length ? (
            <p className="muted small" data-testid="trial-no-reference">
              先到下面的“参考音频”里登记一条，TTS 要模仿它的语气。
            </p>
          ) : null}
          <div className="row-wrap">
            <input
              className="input trial-text"
              data-testid="trial-text"
              placeholder={`要合成的话，不写就用例句：${trialSentence(language)}`}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            <select
              className="input select"
              data-testid="trial-language"
              value={language}
              onChange={(event) => setLanguage(event.target.value as InferenceLanguage)}
            >
              {inferenceLanguages.map((item) => (
                <option key={item} value={item}>
                  {inferenceLanguageLabel(item)}
                </option>
              ))}
            </select>
            <select
              className="input select"
              data-testid="trial-model"
              value={modelId ?? ''}
              onChange={(event) => setModelId(Number(event.target.value))}
            >
              {models.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}（{item.version}）{item.isDefault ? '（默认）' : ''}
                </option>
              ))}
            </select>
            {references.length > 1 ? (
              <select
                className="input select"
                data-testid="trial-reference"
                value={referenceId ?? ''}
                onChange={(event) => setReferenceId(Number(event.target.value))}
              >
                {references.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.text.length > 16 ? `${item.text.slice(0, 16)}…` : item.text}
                  </option>
                ))}
              </select>
            ) : null}
            <button
              type="button"
              className="button"
              data-testid="trial-submit"
              disabled={busy || !ready || compute.blocked}
              onClick={() => void submit(modelId)}
            >
              合成试听
            </button>
            <ComputeHintView hint={compute.hint} />
          </div>
          <ParamsPanel
            params={params}
            values={values}
            controls={controls}
            onChange={(name, value) => setValues((old) => ({ ...old, [name]: value }))}
          />
        </>
      )}
      {error ? (
        <div className="notice notice-error" data-testid="trial-error">
          {error}
        </div>
      ) : null}
      {current ? <CurrentInference key={current.id} record={current} /> : null}
    </div>
  )
}

// 折叠的参数面板。参数由后端列出：调参插件关掉，它的参数随之消失。
function ParamsPanel({
  params,
  values,
  controls,
  onChange,
}: {
  params: InferenceParam[]
  values: Record<string, number>
  controls: InferenceParamControls
  onChange: (name: string, value: number) => void
}) {
  // 调参插件的控件晚于本页登记或被撤下时重画。
  const [, setVersion] = useState(0)
  useEffect(() => controls.subscribe(() => setVersion((value) => value + 1)), [controls])

  return (
    <details className="stack" data-testid="inference-params">
      <summary>参数</summary>
      {params.length ? (
        params.map((param) => {
          const Control = controls.get(param.name) ?? DefaultControl
          return (
            <div key={param.name} data-testid={`param-row-${param.name}`}>
              <Control param={param} value={values[param.name] ?? param.default} onChange={(value) => onChange(param.name, value)} />
            </div>
          )
        })
      ) : (
        <p className="muted small" data-testid="inference-params-empty">
          没有可调的参数：调参插件都没有启用。
        </p>
      )}
    </details>
  )
}

// 通用的数值滑块，给没有自带控件的参数用。
function DefaultControl({ param, value, onChange }: InferenceParamControlProps) {
  return (
    <label className="field">
      <span>
        {param.title}：<span data-testid={`param-${param.name}-value`}>{formatParamValue(value, param.step)}</span>
      </span>
      <input
        type="range"
        data-testid={`param-${param.name}`}
        min={param.min}
        max={param.max}
        step={param.step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      {param.description ? <span className="muted small">{param.description}</span> : null}
    </label>
  )
}

// 刚提交的这次：跟进任务进度，成功后直接试听。
function CurrentInference({ record }: { record: Inference }) {
  const task = useTask(record.taskId)
  const status = task?.status ?? record.status
  return (
    <div className="stack" data-testid="inference-current">
      {task && status !== 'succeeded' ? <TaskProgress task={task} title="合成试听" /> : null}
      {status === 'succeeded' ? (
        <audio controls src={`/api/gsv/inferences/${record.id}/audio`} data-testid="inference-result-audio" />
      ) : null}
    </div>
  )
}
