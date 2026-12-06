// 素材这一步：上传、删除、整体更换。收起时一行摘要（“3 段，共 42 分钟”）。
// 素材变了数据集的版本号就变；正被清洗或训练使用时后端不让改，错误原样显示。
import { useEffect, useRef, useState } from 'react'
import type { Material } from '@cyrano/shared'
import { apiGet, apiRequest, type StepBlockProps } from '@cyrano/client-util'
import { ImportCleanedButton } from './ImportCleaned'
import { useDataset } from './useDataset'
import { formatDuration, materialReport, messageOf } from './view'

export function MaterialBlock({ character, revision, changed, report }: StepBlockProps) {
  const { dataset, error: loadError } = useDataset(character.id, revision)
  const [materials, setMaterials] = useState<Material[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const replaceInput = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const locked = dataset?.status === 'preprocessing'

  useEffect(() => {
    if (!dataset) return
    apiGet<Material[]>(`/api/datasets/${dataset.id}/materials`)
      .then((list) => alive.current && setMaterials(list))
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [dataset?.id, dataset?.version, dataset?.pendingMaterialCount, revision])

  useEffect(() => {
    if (!materials) return
    report(materialReport(materials.length, materials.reduce((sum, item) => sum + item.duration, 0)))
  }, [materials])

  // 新增和整体更换都是一次请求：一次上传只让版本号变一次。
  const send = async (files: FileList | null, method: 'POST' | 'PUT', element: HTMLInputElement | null) => {
    if (!files?.length || !dataset) return
    setBusy(true)
    setError(null)
    try {
      const form = new FormData()
      for (const file of [...files]) form.append('file', file, file.name)
      await apiRequest<Material[]>(`/api/datasets/${dataset.id}/materials`, { method, body: form })
      changed()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    } finally {
      if (alive.current) setBusy(false)
      if (element) element.value = ''
    }
  }

  const replaceAll = (files: FileList | null) => {
    if (!files?.length) return
    if (!window.confirm('整体更换会清空全部素材和切片，再放进新的，确定吗？')) {
      if (replaceInput.current) replaceInput.current.value = ''
      return
    }
    void send(files, 'PUT', replaceInput.current)
  }

  const act = async (path: string, method: string) => {
    setError(null)
    try {
      await apiRequest(path, { method })
      changed()
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }

  const shownError = error ?? loadError

  return (
    <div className="stack" data-testid="materials">
      <div className="between">
        <div className="row-wrap">
          <strong data-testid="dataset-version">版本 {dataset?.version ?? '—'}</strong>
          {dataset ? (
            <span className="muted small" data-testid="dataset-updated">
              更新于 {new Date(dataset.updatedAt).toLocaleString()}
            </span>
          ) : null}
          {dataset ? (
            <span className="muted small" data-testid="dataset-summary">
              素材 {dataset.materialCount} 份（{dataset.pendingMaterialCount} 份没清洗），切片 {dataset.keptSliceCount}/{dataset.sliceCount} 段
              （{dataset.unreviewedCount} 段没校对），共 {Number(dataset.totalDuration.toFixed(1))} 秒
            </span>
          ) : null}
        </div>
        <div className="row-wrap">
          <label className="button">
            新增素材
            <input
              ref={input}
              type="file"
              multiple
              hidden
              accept="audio/*,video/*"
              data-testid="material-upload"
              disabled={busy || locked}
              onChange={(event) => void send(event.target.files, 'POST', input.current)}
            />
          </label>
          <label className="button">
            整体更换
            <input
              ref={replaceInput}
              type="file"
              multiple
              hidden
              accept="audio/*,video/*"
              data-testid="material-replace"
              disabled={busy || locked}
              onChange={(event) => replaceAll(event.target.files)}
            />
          </label>
          {dataset ? <ImportCleanedButton dataset={dataset} disabled={busy || locked} onChanged={changed} testid="import-material" /> : null}
        </div>
      </div>
      {shownError ? (
        <div className="notice notice-error" data-testid="dataset-detail-error">
          {shownError}
        </div>
      ) : null}
      <ul className="list">
        {materials?.map((item) => (
          <li key={item.id} className="list-item" data-testid={`material-item-${item.id}`}>
            <div>
              <strong>{item.name}</strong>
              <div className="muted small">
                {formatDuration(item.duration)}，{(item.size / 1024 / 1024).toFixed(1)} MB，
                <span data-testid={`material-cleaned-${item.id}`}>{item.cleaned ? '已清洗' : '没清洗'}</span>
              </div>
            </div>
            <button
              type="button"
              className="button button-quiet"
              data-testid={`material-delete-${item.id}`}
              disabled={locked}
              onClick={() => void act(`/api/materials/${item.id}`, 'DELETE')}
            >
              删除
            </button>
          </li>
        ))}
        {materials?.length === 0 ? <li className="muted small">还没有素材。上传这个角色的语音，音频或视频都可以。</li> : null}
      </ul>
      {dataset ? (
        <div className="row-wrap">
          <button
            type="button"
            className="button button-quiet"
            data-testid="dataset-delete"
            disabled={locked}
            onClick={() => void act(`/api/datasets/${dataset.id}`, 'DELETE')}
          >
            删除数据集
          </button>
          <span className="muted small">清空素材和切片，已训练的模型保留，版本号第一段加 1。</span>
        </div>
      ) : null}
    </div>
  )
}
