// 模型这一步里的 GSV 块：标题是引擎名加类别标记（TTS），下面是这个角色的 GSV 模型表。
// 表头旁的按钮、表里正在训练的行、试用区由训练和推理插件放进来；这里管模型表和导入。
import { useEffect, useRef, useState } from 'react'
import type { Dataset, VoiceModel } from '@cyrano/shared'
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
import { gsvModelReport, messageOf, modelDetail } from './view'

export function GsvBlock({ slots, character, revision, changed, report }: StepBlockProps & { slots: CharacterSlots }) {
  const [models, setModels] = useState<VoiceModel[] | null>(null)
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
      apiGet<VoiceModel[]>(`/api/gsv/models?characterId=${character.id}`),
      // 数据集现在的版本号，用来标出“基于 x，当前 y”；数据集插件没开就没有。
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
      ...gsvModelReport(models.length),
      summary: models.length ? (
        <>
          <VoiceMark kind="tts" /> {models.length} 个
        </>
      ) : undefined,
    })
  }, [models?.length])

  const send = async (path: string, method: string, body?: unknown) => {
    await apiRequest(path, { method, body: body === undefined ? undefined : JSON.stringify(body) })
    changed()
  }

  const importModel = async ({ name, note, files }: { name: string; note: string; files: Record<string, File> }) => {
    const form = new FormData()
    form.append('characterId', String(character.id))
    form.append('name', name)
    if (note) form.append('note', note)
    form.append('gpt', files.gpt!)
    form.append('sovits', files.sovits!)
    await apiRequest<VoiceModel>('/api/gsv/models', { method: 'POST', body: form })
    changed()
  }

  const area = { character, revision, changed, listen }

  return (
    <section className="card engine-card" data-testid="gsv-block">
      <div className="engine-head">
        <div>
          <h4>
            GSV <VoiceMark kind="tts" />
          </h4>
          <div className="muted small">TTS：给一句文字，用这个角色的声音念出来</div>
        </div>
        <div className="row-wrap">
          <EngineSlot slots={slots} slot="model.gsv.actions" {...area} />
          <button type="button" className="button" data-testid="gsv-import-open" onClick={() => setImporting(true)}>
            导入模型
          </button>
        </div>
      </div>
      {error ? (
        <div className="notice notice-error" data-testid="gsv-error">
          {error}
        </div>
      ) : null}
      <EngineModelTable
        prefix="gsv"
        models={(models ?? []).map((model) => ({
          id: model.id,
          name: model.name,
          detail: modelDetail(model),
          datasetVersion: model.datasetVersion,
          createdAt: model.createdAt,
          isDefault: model.isDefault,
        }))}
        currentVersion={currentVersion}
        rows={<EngineSlot slots={slots} slot="model.gsv.rows" {...area} />}
        empty="还没有模型。训练得到的模型会自动出现在这里，也可以导入已有的。"
        onRename={(id, name) => send(`/api/gsv/models/${id}`, 'PATCH', { name })}
        onDelete={(id) => send(`/api/gsv/models/${id}`, 'DELETE')}
        onSetDefault={(id, value) => send(`/api/gsv/models/${id}`, 'PATCH', { isDefault: value })}
        onListen={(modelId) => setListen((old) => ({ modelId, nonce: (old?.nonce ?? 0) + 1 }))}
      />
      <EngineSlot slots={slots} slot="model.gsv.trial" {...area} />

      {importing ? (
        <ImportDialog
          prefix="gsv"
          title="导入 GSV 模型"
          hint="选一对配套的权重文件：语言模型（.ckpt）和声学模型（.pth）。版本会自动识别。"
          withNote
          fields={[
            { key: 'gpt', label: '语言模型（GPT）', accept: '.ckpt', required: true },
            { key: 'sovits', label: '声学模型（SoVITS）', accept: '.pth', required: true },
          ]}
          onImport={importModel}
          onClose={() => setImporting(false)}
        />
      ) : null}
    </section>
  )
}
