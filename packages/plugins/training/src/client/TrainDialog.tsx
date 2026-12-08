// 训练新模型：表头旁的按钮，点开选底模、起名字、调参数后开始训练。
// 要等清洗校对完成才能训练，按钮灰着并写明原因；训练开始后在模型表里作为一行显示进度。
import { useEffect, useRef, useState } from 'react'
import {
  modelVersions,
  trainingParamSpecs,
  type Dataset,
  type ModelVersion,
  type Training,
  type TrainingParams,
} from '@cyrano/shared'
import { ComputeHintView, apiGet, apiRequest, useComputeHint, type EngineAreaProps } from '@cyrano/client-util'
import { messageOf, trainingBlocker } from './view'

const defaults = Object.fromEntries(
  Object.entries(trainingParamSpecs).map(([key, spec]) => [key, spec.default]),
) as unknown as TrainingParams

export function TrainButton({ character, revision, changed }: EngineAreaProps) {
  const [dataset, setDataset] = useState<Dataset | null>(null)
  const [open, setOpen] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    apiGet<Dataset>(`/api/datasets?characterId=${character.id}`)
      .then((value) => alive.current && setDataset(value))
      .catch(() => alive.current && setDataset(null))
  }, [character.id, revision])

  const blocker = trainingBlocker(dataset)

  return (
    <>
      <button
        type="button"
        className="button button-primary"
        data-testid="train-gsv-open"
        disabled={blocker !== null}
        title={blocker ?? undefined}
        onClick={() => setOpen(true)}
      >
        训练新模型
      </button>
      {open && dataset ? (
        <TrainDialog
          characterId={character.id}
          dataset={dataset}
          onClose={() => setOpen(false)}
          onStarted={() => {
            setOpen(false)
            changed()
          }}
        />
      ) : null}
    </>
  )
}

function TrainDialog({
  characterId,
  dataset,
  onClose,
  onStarted,
}: {
  characterId: number
  dataset: Dataset
  onClose(): void
  onStarted(): void
}) {
  const compute = useComputeHint()
  const [baseModel, setBaseModel] = useState<ModelVersion>('v2Pro')
  const [modelName, setModelName] = useState('')
  const [params, setParams] = useState<TrainingParams>(defaults)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await apiRequest<Training>('/api/gsv/trainings', {
        method: 'POST',
        body: JSON.stringify({ characterId, baseModel, modelName: modelName.trim(), params }),
      })
      onStarted()
    } catch (reason) {
      setError(messageOf(reason))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid="training-form">
      <div className="modal stack">
        <h2>训练 GSV 模型</h2>
        <p className="small" data-testid="training-dataset-info">
          用数据集版本 {dataset.version} 里没剔除的 {dataset.keptSliceCount} 段切片（{Math.round(dataset.totalDuration)} 秒）训练。
          {dataset.pendingMaterialCount > 0 ? `还有 ${dataset.pendingMaterialCount} 份新素材没清洗，不会参与训练。` : ''}
        </p>
        <label className="field">
          底模
          <select
            className="input select"
            data-testid="training-base-model"
            value={baseModel}
            onChange={(event) => setBaseModel(event.target.value as ModelVersion)}
          >
            {modelVersions.map((version) => (
              <option key={version} value={version}>
                {version}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          模型名字
          <input
            className="input"
            data-testid="training-model-name"
            value={modelName}
            placeholder="训练出的模型叫什么"
            onChange={(event) => setModelName(event.target.value)}
          />
        </label>
        <details data-testid="training-params">
          <summary>训练参数</summary>
          <div className="row-wrap">
            {(Object.keys(trainingParamSpecs) as Array<keyof TrainingParams>).map((key) => {
              const spec = trainingParamSpecs[key]
              return (
                <label key={key} className="field">
                  {spec.title}（{spec.min} 到 {spec.max}）
                  <input
                    className="input"
                    type="number"
                    data-testid={`training-param-${key}`}
                    min={spec.min}
                    max={spec.max}
                    step={1}
                    value={params[key]}
                    onChange={(event) => setParams((old) => ({ ...old, [key]: Number(event.target.value) }))}
                  />
                </label>
              )
            })}
          </div>
        </details>
        {error ? (
          <div className="notice notice-error" data-testid="training-error">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <ComputeHintView hint={compute.hint} />
          <button type="button" className="button" data-testid="training-cancel" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            data-testid="training-submit"
            disabled={busy || !modelName.trim() || compute.blocked}
            onClick={() => void submit()}
          >
            开始训练
          </button>
        </div>
      </div>
    </div>
  )
}
