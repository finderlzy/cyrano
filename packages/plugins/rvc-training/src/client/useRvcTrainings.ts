// 读这个角色的 RVC 训练记录，新的在前。revision 变了就重读。
import { useEffect, useRef, useState } from 'react'
import type { RvcTraining } from '@cyrano/shared'
import { apiGet } from '@cyrano/client-util'

export function useRvcTrainings(characterId: number, revision: number): RvcTraining[] | null {
  const [trainings, setTrainings] = useState<RvcTraining[] | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    apiGet<RvcTraining[]>(`/api/rvc/trainings?characterId=${characterId}`)
      .then((list) => alive.current && setTrainings([...list].reverse()))
      .catch(() => alive.current && setTrainings([]))
  }, [characterId, revision])
  return trainings
}
