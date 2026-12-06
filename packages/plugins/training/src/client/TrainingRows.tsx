// 模型表里正在训练的行：排队、训练中、失败或取消的训练，用任务进度组件就地显示进度、出错、取消、重试。
// 训练成功后它的模型已经登记，这一行就让位给模型表里那一行。
import { useEffect, useRef } from 'react'
import { isTaskActive, type Training } from '@cyrano/shared'
import { TaskProgress, apiRequest, datasetVersionNote, useTask, type EngineAreaProps } from '@cyrano/client-util'
import { useTrainings } from './useTrainings'

export function TrainingRows({ character, revision, changed }: EngineAreaProps) {
  const trainings = useTrainings(character.id, revision)
  const shown = (trainings ?? []).filter((item) => item.status !== 'succeeded')
  return (
    <>
      {shown.map((training) => (
        <TrainingRow key={training.id} training={training} changed={changed} />
      ))}
    </>
  )
}

function TrainingRow({ training, changed }: { training: Training; changed(): void }) {
  // 还没结束的跟着任务轮询；结束时让大家重读一次，拿到登记出的模型。
  const task = useTask(training.taskId)
  const status = task?.status ?? training.status
  const wasActive = useRef(isTaskActive(training.status))
  useEffect(() => {
    if (isTaskActive(status)) wasActive.current = true
    else if (wasActive.current) {
      wasActive.current = false
      changed()
    }
  }, [status])

  const remove = async () => {
    await apiRequest<void>(`/api/gsv/trainings/${training.id}`, { method: 'DELETE' })
    changed()
  }

  return (
    <div className="model-row model-row-training" data-testid={`training-item-${training.id}`} data-status={status}>
      <div className="training-main">
        <div>
          {training.modelName} <span className="status status-warn small" data-testid={`training-item-status-${training.id}`}>{statusText(status)}</span>
        </div>
        <div className="muted small" data-testid={`training-item-version-${training.id}`}>
          {datasetVersionNote(training.datasetVersion, null)}（{training.sliceIds.length} 段切片）· 底模 {training.baseModel} ·
          声学 {training.params.sovitsEpochs} 轮，语言 {training.params.gptEpochs} 轮
        </div>
        {task ? <TaskProgress task={task} title="训练" /> : null}
      </div>
      {!isTaskActive(status) ? (
        <button
          type="button"
          className="button button-quiet"
          data-testid={`training-item-delete-${training.id}`}
          onClick={() => void remove()}
        >
          删除记录
        </button>
      ) : null}
    </div>
  )
}

function statusText(status: Training['status']): string {
  return { queued: '排队中', running: '训练中', succeeded: '成功', failed: '失败', cancelled: '已取消' }[status]
}
