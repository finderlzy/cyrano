// 训练新模型（变声）：表头旁的按钮，点开起名字、调参数后开始训练。
// 不要求校对，有可用的切片就能训练；没有时按钮照样能点，点了在卡片里写明缺什么并给一个去清洗的入口。
import { useEffect, useRef, useState } from 'react'
import { rvcPitchMethods, type Dataset, type RvcTraining, type RvcTrainingParams } from '@cyrano/shared'
import { ComputeHintView, apiGet, apiRequest, useComputeHint, type EngineAreaProps } from '@cyrano/client-util'
import { messageOf, rvcTrainingBlocker } from './view'

export function RvcTrainButton({ character, revision, changed, goTo }: EngineAreaProps) {
  const [dataset, setDataset] = useState<Dataset | null>(null)
  const [open, setOpen] = useState(false)
  const [showBlocker, setShowBlocker] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    setLoaded(false)
    apiGet<Dataset>(`/api/datasets?characterId=${character.id}`)
      .then((value) => alive.current && setDataset(value))
      .catch(() => alive.current && setDataset(null))
      .finally(() => alive.current && setLoaded(true))
  }, [character.id, revision])

  const blocker = rvcTrainingBlocker(dataset)

  return (
    <>
      <div className="char-train-stack">
        <button
          type="button"
          className="button button-primary"
          data-testid="train-rvc-open"
          disabled={!loaded}
          onClick={() => {
            if (blocker) {
              setShowBlocker(true)
              return
            }
            setShowBlocker(false)
            setOpen(true)
          }}
        >
          训练
        </button>
        {showBlocker && blocker ? (
          <div className="char-train-need" data-testid="train-rvc-blocker">
            <span>{blocker}</span>
            <button type="button" className="button" data-testid="train-rvc-go-clean" onClick={() => goTo('clean')}>
              去清洗
            </button>
          </div>
        ) : null}
      </div>
      {open && dataset ? (
        <Dialog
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

function Dialog({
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
  const [modelName, setModelName] = useState('')
  const [epochs, setEpochs] = useState(200)
  const [batchSize, setBatchSize] = useState(4)
  const [pitchMethod, setPitchMethod] = useState<RvcTrainingParams['pitchMethod']>('rmvpe')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await apiRequest<RvcTraining>('/api/rvc/trainings', {
        method: 'POST',
        body: JSON.stringify({ characterId, modelName: modelName.trim(), params: { epochs, batchSize, pitchMethod } }),
      })
      onStarted()
    } catch (reason) {
      setError(messageOf(reason))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid="rvc-training-form">
      <div className="modal stack">
        <h2>训练 RVC 模型</h2>
        <p className="small" data-testid="rvc-training-info">
          用数据集版本 {dataset.version} 里没剔除的 {dataset.keptSliceCount} 段切片训练，不要求校对。固定使用 40 kHz、v2 底模。
        </p>
        <label className="field">
          模型名字
          <input
            className="input"
            data-testid="rvc-training-name"
            value={modelName}
            placeholder="训练出的模型叫什么"
            onChange={(event) => setModelName(event.target.value)}
          />
        </label>
        <div className="row-wrap">
          <label className="field">
            训练轮数
            <input
              className="input"
              data-testid="rvc-training-epochs"
              type="number"
              min={1}
              max={1000}
              value={epochs}
              onChange={(event) => setEpochs(Number(event.target.value))}
            />
          </label>
          <label className="field">
            每批条数
            <input
              className="input"
              data-testid="rvc-training-batch"
              type="number"
              min={1}
              max={32}
              value={batchSize}
              onChange={(event) => setBatchSize(Number(event.target.value))}
            />
          </label>
          <label className="field">
            音高算法
            <select
              className="input select"
              data-testid="rvc-training-pitch"
              value={pitchMethod}
              onChange={(event) => setPitchMethod(event.target.value as RvcTrainingParams['pitchMethod'])}
            >
              {rvcPitchMethods.map((method) => (
                <option key={method} value={method}>
                  {method}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error ? (
          <div className="notice notice-error" data-testid="rvc-training-error">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <ComputeHintView hint={compute.hint} />
          <button type="button" className="button" data-testid="rvc-training-cancel" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            data-testid="rvc-training-submit"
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
