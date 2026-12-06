// 角色列表里的小状态：清洗出错或清洗中。
import { useEffect } from 'react'
import { useTask, type StatusPartProps } from '@cyrano/client-util'
import { useDataset } from './useDataset'
import { cleanReport, cleanStatusPart } from './view'

export function CleanStatusPart({ character, revision, report }: StatusPartProps) {
  const { dataset } = useDataset(character.id, revision)
  const task = useTask(dataset?.taskId ?? null)
  const part = dataset ? cleanStatusPart(cleanReport(dataset, task)) : null
  useEffect(() => {
    if (dataset) report(part)
  }, [dataset === null, part])
  return null
}
