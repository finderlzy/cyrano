// 模型表里正在训练的行（变声）：排队、训练中、失败或取消的训练，用任务进度组件就地显示进度、出错、取消、重试。
// 训练成功后它的模型已经登记，这一行就让位给模型表里那一行。
import { useEffect, useRef } from 'react'
import { isTaskActive, type RvcTraining } from '@cyrano/shared'
import { TaskProgress, apiRequest, useTask, type EngineAreaProps } from '@cyrano/client-util'
import { useRvcTrainings } from './useRvcTrainings'

export function RvcTrainingRows({ character, revision, changed }: EngineAreaProps) {
  const trainings = useRvcTrainings(character.id, revision)
  const shown = (trainings ?? []).filter((item) => item.status !== 'succeeded')
  return (
    <>
      {shown.map((training) => (
        <Row key={training.id} training={training} changed={changed} />
      ))}
    </>
  )
}

const statusText = { queued: '排队中', running: '训练中', succeeded: '成功', failed: '失败', cancelled: '已取消' } as const

function Row({ training, changed }: { training: RvcTraining; changed(): void }) {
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
    await apiRequest<void>(`/api/rvc/trainings/${training.id}`, { method: 'DELETE' })
    changed()
  }

  return (
    <div className="model-row model-row-training" data-testid={`rvc-training-${training.id}`} data-status={status}>
      <div className="training-main">
        <div>
          {training.modelName}{' '}
          <span className="status status-warn small" data-testid={`rvc-training-status-${training.id}`}>
            {statusText[status]}
          </span>
        </div>
        <div className="muted small">
          基于数据集 {training.datasetVersion}（{training.sliceIds.length} 段切片）· {training.params.epochs} 轮，批量{' '}
          {training.params.batchSize}，{training.params.pitchMethod}
        </div>
        {task ? <TaskProgress task={task} title="训练" /> : null}
      </div>
      {!isTaskActive(status) ? (
        <button type="button" className="button button-quiet" data-testid={`rvc-training-delete-${training.id}`} onClick={() => void remove()}>
          删除记录
        </button>
      ) : null}
    </div>
  )
}
