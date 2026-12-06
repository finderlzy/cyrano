// 读角色唯一的一份数据集。revision 变了（别的块改了数据）就重读；组件卸掉后不再更新界面。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dataset } from '@cyrano/shared'
import { apiGet } from '@cyrano/client-util'
import { messageOf } from './view'

export function useDataset(characterId: number, revision: number) {
  const [dataset, setDataset] = useState<Dataset | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const reload = useCallback(async () => {
    try {
      const value = await apiGet<Dataset>(`/api/datasets?characterId=${characterId}`)
      if (!alive.current) return
      setDataset(value)
      setError(null)
    } catch (reason) {
      if (alive.current) setError(messageOf(reason))
    }
  }, [characterId])

  useEffect(() => {
    void reload()
  }, [reload, revision])

  return { dataset, error, reload }
}
