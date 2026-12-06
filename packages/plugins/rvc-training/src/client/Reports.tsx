// 变声训练往“模型”这一步和角色列表报告的两个小块：不画任何东西，只报告“有训练在跑”。
import { useEffect } from 'react'
import { useTask, type StatusPartProps, type StepBlockProps } from '@cyrano/client-util'
import { rvcTrainingReport, rvcTrainingStatusPart } from './view'
import { useRvcTrainings } from './useRvcTrainings'

export function RvcTrainingStepReport({ character, revision, changed, report }: StepBlockProps) {
  const trainings = useRvcTrainings(character.id, revision)
  const first = trainings?.find((item) => item.status === 'queued' || item.status === 'running')
  const task = useTask(first?.taskId ?? null)
  useEffect(() => {
    if (trainings) report(rvcTrainingReport(trainings))
  }, [trainings])
  // 训练结束了（成功、失败、取消）：让大家重读，拿到登记出的模型。
  useEffect(() => {
    if (first && task && task.status !== 'queued' && task.status !== 'running') changed()
  }, [task?.status])
  return null
}

export function RvcTrainingStatusPart({ character, revision, report }: StatusPartProps) {
  const trainings = useRvcTrainings(character.id, revision)
  useEffect(() => {
    if (trainings) report(rvcTrainingStatusPart(trainings))
  }, [trainings])
  return null
}
