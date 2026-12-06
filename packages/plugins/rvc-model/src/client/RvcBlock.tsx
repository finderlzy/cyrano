// 模型这一步里的 RVC 块：标题是引擎名加类别标记（变声），下面是这个角色的 RVC 模型表。
// 结构和 GSV 那一块相同；表头旁的按钮、表里正在训练的行、试变声区由训练和推理插件放进来。
import { useEffect, useRef, useState } from 'react'
import type { Dataset, RvcModel } from '@cyrano/shared'
import {
  EngineModelTable,
  EngineSlot,
  ImportDialog,
  VoiceMark,
  apiGet,
  apiRequest,
  type CharacterSlots,
  type ListenRequest,
  type StepBlockProps,
} from '@cyrano/client-util'
import { messageOf, rvcModelDetail, rvcModelReport } from './view'

export function RvcBlock({ slots, character, revision, changed, report }: StepBlockProps & { slots: CharacterSlots }) {
  const [models, setModels] = useState<RvcModel[] | null>(null)
  const [currentVersion, setCurrentVersion] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [listen, setListen] = useState<ListenRequest | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    Promise.all([
      apiGet<RvcModel[]>(`/api/rvc/models?characterId=${character.id}`),
      apiGet<Dataset>(`/api/datasets?characterId=${character.id}`).catch(() => null),
    ])
      .then(([list, dataset]) => {
        if (!alive.current) return
        setModels(list)
        setCurrentVersion(dataset?.version ?? null)
      })
      .catch((reason) => alive.current && setError(messageOf(reason)))
  }, [character.id, revision])

  useEffect(() => {
    if (!models) return
    report({
      ...rvcModelReport(models.length),
      summary: models.length ? (
        <>
          <VoiceMark kind="conversion" /> {models.length} 个
        </>
      ) : undefined,
    })
  }, [models?.length])

  const send = async (path: string, method: string, body?: unknown) => {
    await apiRequest(path, { method, body: body === undefined ? undefined : JSON.stringify(body) })
    changed()
  }

  const importModel = async ({ name, files }: { name: string; note: string; files: Record<string, File> }) => {
    const form = new FormData()
    form.append('characterId', String(character.id))
    form.append('name', name)
    form.append('file', files.weights!)
    if (files.index) form.append('index', files.index)
    await apiRequest<RvcModel>('/api/rvc/models/import', { method: 'POST', body: form })
    changed()
  }

  const area = { character, revision, changed, listen }

  return (
    <section className="card engine-card" data-testid="rvc-block">
      <div className="engine-head">
        <div>
          <h4>
            RVC <VoiceMark kind="conversion" />
          </h4>
          <div className="muted small">变声：把录音变成这个角色的声音</div>
        </div>
        <div className="row-wrap">
          <EngineSlot slots={slots} slot="model.rvc.actions" {...area} />
          <button type="button" className="button" data-testid="rvc-import-open" onClick={() => setImporting(true)}>
            导入模型
          </button>
        </div>
      </div>
      {error ? (
        <div className="notice notice-error" data-testid="rvc-error">
          {error}
        </div>
      ) : null}
      <EngineModelTable
        prefix="rvc"
        models={(models ?? []).map((model) => ({
          id: model.id,
          name: model.name,
          detail: rvcModelDetail(model),
          datasetVersion: model.datasetVersion,
          createdAt: model.createdAt,
          isDefault: model.isDefault,
        }))}
        currentVersion={currentVersion}
        rows={<EngineSlot slots={slots} slot="model.rvc.rows" {...area} />}
        empty="还没有模型。训练得到的模型会自动出现在这里，也可以导入已有的。"
        onRename={(id, name) => send(`/api/rvc/models/${id}`, 'PATCH', { name })}
        onDelete={(id) => send(`/api/rvc/models/${id}`, 'DELETE')}
        onSetDefault={(id, value) => send(`/api/rvc/models/${id}`, 'PATCH', { isDefault: value })}
        onListen={(modelId) => setListen((old) => ({ modelId, nonce: (old?.nonce ?? 0) + 1 }))}
      />
      <EngineSlot slots={slots} slot="model.rvc.trial" {...area} />

      {importing ? (
        <ImportDialog
          prefix="rvc"
          title="导入 RVC 模型"
          hint="仅接受 40 kHz、v2 的 .pth 权重；可附带 .index 索引。"
          fields={[
            { key: 'weights', label: '权重文件', accept: '.pth', required: true },
            { key: 'index', label: '索引文件', accept: '.index', required: false },
          ]}
          onImport={importModel}
          onClose={() => setImporting(false)}
        />
      ) : null}
    </section>
  )
}
