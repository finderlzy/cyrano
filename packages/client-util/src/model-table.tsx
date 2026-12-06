// 角色页模型这一步里某个引擎的模型表：列出这个角色在这个引擎下的全部模型，这里就是模型管理。
// 每行写名字、基于哪个数据集版本、训练或导入的时间、是不是默认，带试听；行尾可以改名、删除、设为默认。
// 正在训练的模型作为表里的一行（rows）由训练插件放进来。GSV 和 RVC 共用，只在 prefix 上不同。
import { useState, type ReactNode } from 'react'
import { datasetVersionNote, isDatasetVersionStale } from './dataset-version'
import { formatModelTime } from './model-view'

export interface ModelRowData {
  id: number
  name: string
  /** 名字下面的一行小字，例如“v2ProPlus · 训练”。 */
  detail: string
  datasetVersion: string | null
  createdAt: string
  isDefault: boolean
}

export interface EngineModelTableProps {
  /** testid 的前缀，例如 gsv、rvc。 */
  prefix: string
  models: ModelRowData[]
  /** 数据集现在的版本号；数据集插件没开为 null。 */
  currentVersion: string | null
  /** 表里正在训练的那些行，由训练插件放进来。 */
  rows?: ReactNode
  /** 空表时的说明。 */
  empty: string
  onRename(id: number, name: string): Promise<void>
  onDelete(id: number): Promise<void>
  onSetDefault(id: number, value: boolean): Promise<void>
  onListen(id: number): void
}

export function EngineModelTable({
  prefix,
  models,
  currentVersion,
  rows,
  empty,
  onRename,
  onDelete,
  onSetDefault,
  onListen,
}: EngineModelTableProps) {
  const [menu, setMenu] = useState<number | null>(null)
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null)
  const [deleting, setDeleting] = useState<ModelRowData | null>(null)
  const [error, setError] = useState<string | null>(null)

  const run = async (work: () => Promise<void>, after?: () => void) => {
    setError(null)
    try {
      await work()
      after?.()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setDeleting(null)
    }
  }

  return (
    <div className="model-table" data-testid={`${prefix}-models`}>
      {error ? (
        <div className="notice notice-error" data-testid={`${prefix}-model-error`}>
          {error}
        </div>
      ) : null}
      <div className="model-row model-row-head">
        <span>名字</span>
        <span>基于数据集 · 训练 / 导入时间</span>
        <span />
        <span>试听</span>
        <span />
      </div>
      {models.map((model) => (
        <div key={model.id} className="model-row" data-testid={`${prefix}-model-${model.id}`}>
          <div>
            {editing?.id === model.id ? (
              <div className="row-wrap">
                <input
                  className="input"
                  data-testid={`${prefix}-model-name-input-${model.id}`}
                  value={editing.name}
                  onChange={(event) => setEditing({ id: model.id, name: event.target.value })}
                />
                <button
                  type="button"
                  className="button button-primary"
                  data-testid={`${prefix}-model-name-save-${model.id}`}
                  disabled={!editing.name.trim()}
                  onClick={() => void run(() => onRename(model.id, editing.name.trim()), () => setEditing(null))}
                >
                  保存
                </button>
                <button type="button" className="button" onClick={() => setEditing(null)}>
                  取消
                </button>
              </div>
            ) : (
              <>
                <div className="model-name" title={model.name} data-testid={`${prefix}-model-name-${model.id}`}>
                  {model.name}
                </div>
                <div className="muted small">{model.detail}</div>
              </>
            )}
          </div>
          <div className="model-meta">
            <span
              className={isDatasetVersionStale(model.datasetVersion, currentVersion) ? 'status status-warn small' : 'muted small'}
              data-testid={`${prefix}-model-dataset-version-${model.id}`}
            >
              {model.datasetVersion ? datasetVersionNote(model.datasetVersion, currentVersion) : '导入，无数据集版本'}
            </span>
            <span className="muted small" data-testid={`${prefix}-model-time-${model.id}`}>
              {formatModelTime(model.createdAt)}
            </span>
          </div>
          <span>
            {model.isDefault ? (
              <span className="status status-ok small" data-testid={`${prefix}-model-default-${model.id}`}>
                默认
              </span>
            ) : null}
          </span>
          <button type="button" className="button" data-testid={`${prefix}-model-listen-${model.id}`} onClick={() => onListen(model.id)}>
            试听
          </button>
          <div className="model-menu-box">
            <button
              type="button"
              className="button button-quiet"
              aria-label="更多"
              data-testid={`${prefix}-model-menu-${model.id}`}
              onClick={() => setMenu(menu === model.id ? null : model.id)}
            >
              ⋯
            </button>
            {menu === model.id ? (
              <div className="model-menu" data-testid={`${prefix}-model-menu-list-${model.id}`}>
                <button
                  type="button"
                  data-testid={`${prefix}-model-edit-${model.id}`}
                  onClick={() => {
                    setEditing({ id: model.id, name: model.name })
                    setMenu(null)
                  }}
                >
                  改名
                </button>
                <button
                  type="button"
                  data-testid={`${prefix}-model-set-default-${model.id}`}
                  onClick={() => {
                    setMenu(null)
                    void run(() => onSetDefault(model.id, !model.isDefault))
                  }}
                >
                  {model.isDefault ? '取消默认' : '设为默认'}
                </button>
                <button
                  type="button"
                  className="danger"
                  data-testid={`${prefix}-model-delete-${model.id}`}
                  onClick={() => {
                    setMenu(null)
                    setDeleting(model)
                  }}
                >
                  删除
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ))}
      {rows}
      {!models.length ? (
        <div className="model-row model-row-empty muted small" data-testid={`${prefix}-model-empty`}>
          {empty}
        </div>
      ) : null}

      {deleting ? (
        <div className="modal-backdrop" data-testid={`${prefix}-model-delete-dialog`}>
          <div className="modal">
            <h2>删除模型“{deleting.name}”？</h2>
            <p className="muted">权重文件会一并删除，无法恢复。</p>
            <div className="modal-actions">
              <button type="button" className="button" onClick={() => setDeleting(null)}>
                取消
              </button>
              <button
                type="button"
                className="button button-danger"
                data-testid={`${prefix}-model-delete-confirm`}
                onClick={() => void run(() => onDelete(deleting.id), () => setDeleting(null))}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
