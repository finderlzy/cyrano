// 试变声区：上传一段音频，用选好的模型变成这个角色的声音并试听。
// 用哪个模型写成一行小字，点“换”才展开选择；参数面板保持折叠。
// 点了模型表某一行的“试听”：换成那个模型；已经选好了音频就直接变声一遍，没选先提示上传。
import { useEffect, useRef, useState } from 'react'
import { isTaskActive, rvcPitchMethods, rvcPitchShiftRange, type RvcInference, type RvcModel } from '@cyrano/shared'
import { ComputeHintView, TaskProgress, apiGet, apiRequest, useComputeHint, useTask, type EngineAreaProps } from '@cyrano/client-util'
import { messageOf, pitchHint, pitchSummary, trialModelChoice } from './view'

export function RvcTrial({ character, revision, listen }: EngineAreaProps) {
  const compute = useComputeHint()
  const [models, setModels] = useState<RvcModel[]>([])
  const [modelId, setModelId] = useState<number | null>(null)
  const [pitchMethod, setPitchMethod] = useState<RvcInference['pitchMethod']>('rmvpe')
  const [pitchShift, setPitchShift] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [current, setCurrent] = useState<RvcInference | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [changing, setChanging] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    apiGet<RvcModel[]>(`/api/rvc/models?characterId=${character.id}`)
      .then((list) => {
        if (!alive.current) return
        setModels(list)
        setLoaded(true)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [character.id, revision])

  useEffect(() => {
    setModelId((old) => (old !== null && models.some((item) => item.id === old) ? old : trialModelChoice(models, null)))
  }, [models])

  const submit = async (useModel: number | null) => {
    if (useModel === null) {
      setError('还没有可用的模型，先训练或导入一个。')
      return
    }
    if (!file) {
      setError('先上传一段音频，再用这个模型试变声。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const form = new FormData()
      form.append('characterId', String(character.id))
      form.append('modelId', String(useModel))
      form.append('pitchMethod', pitchMethod)
      // 留空表示自动，按建议值变调。
      if (pitchShift.trim() !== '') form.append('pitchShift', pitchShift.trim())
      form.append('file', file)
      const record = await apiRequest<RvcInference>('/api/rvc/inferences', { method: 'POST', body: form })
      if (!alive.current) return
      setCurrent(record)
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const handled = useRef(0)
  useEffect(() => {
    if (!listen || listen.nonce === handled.current || !loaded) return
    handled.current = listen.nonce
    if (!models.some((item) => item.id === listen.modelId)) return
    setModelId(listen.modelId)
    if (!file) {
      setError('先上传一段音频，再用这个模型试变声。')
      return
    }
    void submit(listen.modelId)
  }, [listen?.nonce, loaded])

  const chosen = models.find((item) => item.id === modelId)

  return (
    <div className="engine-trial stack" data-testid="trial-rvc">
      {!models.length ? (
        <p className="muted small" data-testid="rvc-trial-no-model">
          有了模型就能在这里试变声。
        </p>
      ) : (
        <>
          <div className="char-pick-row">
            <span className="muted small" data-testid="rvc-trial-choice">
              模型：{chosen?.name ?? '未选'}
            </span>
            <button type="button" className="button button-quiet char-small" data-testid="rvc-trial-change" onClick={() => setChanging((value) => !value)}>
              {changing ? '收起' : '换'}
            </button>
          </div>
          {changing ? (
            <div className="row-wrap" data-testid="rvc-trial-choose">
              <select
                className="input select"
                data-testid="rvc-inference-model"
                value={modelId ?? ''}
                onChange={(event) => setModelId(Number(event.target.value))}
              >
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name}
                    {model.isDefault ? '（默认）' : ''}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="row-wrap">
            <label className="button">
              上传一段音频
              <input
                type="file"
                hidden
                accept="audio/*"
                data-testid="rvc-inference-file"
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              />
            </label>
            <span className="muted small" data-testid="rvc-inference-file-name">
              {file ? file.name : '还没有选音频'}
            </span>
            <button type="button" className="button button-primary" data-testid="rvc-inference-submit" disabled={busy} onClick={() => void submit(modelId)}>
              变声
            </button>
            <ComputeHintView hint={compute.hint} />
          </div>
          <details>
            <summary>音高设置</summary>
            <div className="row-wrap">
              <label className="field">
                音高算法
                <select
                  className="input select"
                  data-testid="rvc-inference-pitch"
                  value={pitchMethod}
                  onChange={(event) => setPitchMethod(event.target.value as RvcInference['pitchMethod'])}
                >
                  {rvcPitchMethods.map((method) => (
                    <option key={method} value={method}>
                      {method}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                变调（半音）
                <input
                  className="input"
                  data-testid="rvc-inference-shift"
                  type="number"
                  min={rvcPitchShiftRange.min}
                  max={rvcPitchShiftRange.max}
                  step={1}
                  placeholder="自动"
                  value={pitchShift}
                  onChange={(event) => setPitchShift(event.target.value)}
                />
              </label>
            </div>
            <p className="muted small" data-testid="rvc-inference-shift-hint">
              {pitchHint(pitchShift, chosen?.pitchMedian ?? null)}
            </p>
          </details>
        </>
      )}
      {error ? (
        <div className="notice notice-error" data-testid="rvc-trial-error">
          {error}
        </div>
      ) : null}
      {current ? <Current key={current.id} record={current} onReuseShift={(value) => setPitchShift(String(value))} /> : null}
    </div>
  )
}

// 刚提交的这次：跟进任务进度，成功后直接试听，并写明实际变调和建议值，想改可以沿用后重来。
function Current({ record, onReuseShift }: { record: RvcInference; onReuseShift(value: number): void }) {
  const task = useTask(record.taskId)
  const status = task?.status ?? record.status
  const [detail, setDetail] = useState<RvcInference>(record)
  const settled = useRef(false)
  // 任务结束后重新读记录：实际变调、建议值和音高中位数是任务跑完才记下的。
  useEffect(() => {
    if (settled.current || isTaskActive(status)) return
    settled.current = true
    void apiGet<RvcInference>(`/api/rvc/inferences/${record.id}`).then(setDetail).catch(() => undefined)
  }, [status])

  return (
    <div className="stack" data-testid="rvc-current">
      {task && status !== 'succeeded' ? <TaskProgress task={task} title={`变声：${record.inputName}`} /> : null}
      {status === 'succeeded' ? (
        <>
          <audio controls src={`/api/rvc/inferences/${record.id}/audio`} data-testid="rvc-output-audio" />
          <div className="row-wrap">
            <span className="muted small" data-testid="rvc-inference-pitch-summary">
              {pitchSummary(detail)}
            </span>
            {detail.pitchShift !== null ? (
              <button type="button" className="button button-quiet" data-testid="rvc-inference-reuse" onClick={() => onReuseShift(detail.pitchShift!)}>
                沿用此变调
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
