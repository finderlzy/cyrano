// 读这个角色的 GSV 训练记录，新的在前。revision 变了就重读。
import { useEffect, useRef, useState } from 'react'
import type { Training } from '@cyrano/shared'
import { apiGet } from '@cyrano/client-util'

export function useTrainings(characterId: number, revision: number): Training[] | null {
  const [trainings, setTrainings] = useState<Training[] | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    apiGet<Training[]>(`/api/gsv/trainings?characterId=${characterId}`)
      .then((list) => alive.current && setTrainings([...list].reverse()))
      .catch(() => alive.current && setTrainings([]))
  }, [characterId, revision])
  return trainings
}
