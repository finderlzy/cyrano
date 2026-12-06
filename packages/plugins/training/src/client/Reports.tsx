// 训练往“模型”这一步和角色列表报告的两个小块：它们不画任何东西，只报告“有训练在跑”。
import { useEffect } from 'react'
import { useTask, type StatusPartProps, type StepBlockProps } from '@cyrano/client-util'
import { trainingBlockReport, trainingStatusPart } from './view'
import { useTrainings } from './useTrainings'

// 训练记录里还没结束的跟着任务轮询，结束时重读一次记录和别的块。
export function TrainingStepReport({ character, revision, changed, report }: StepBlockProps) {
  const trainings = useTrainings(character.id, revision)
  const first = trainings?.find((item) => item.status === 'queued' || item.status === 'running')
  const task = useTask(first?.taskId ?? null)
  useEffect(() => {
    if (!trainings) return
    report(trainingBlockReport(trainings))
  }, [trainings])
  useEffect(() => {
    if (first && task && task.status !== 'queued' && task.status !== 'running') changed()
  }, [task?.status])
  return null
}

export function TrainingStatusPart({ character, revision, report }: StatusPartProps) {
  const trainings = useTrainings(character.id, revision)
  useEffect(() => {
    if (trainings) report(trainingStatusPart(trainings))
  }, [trainings])
  return null
}
