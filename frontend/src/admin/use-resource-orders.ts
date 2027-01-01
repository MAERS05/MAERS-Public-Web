/** 读取和保存当前收藏后台的资源排序。 */

import { useEffect, useState } from 'react'
import type { ResourceOrders, ResourceScope } from '@/lib/resource-order'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'

const endpoint = '/catalog/resource-order'

export function useResourceOrders() {
  const { request: adminRequest } = useCollectionBackend()
  const [orders, setOrders] = useState<ResourceOrders | null>(null)
  const [loadError, setLoadError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    adminRequest<{ orders: ResourceOrders }>(endpoint, undefined, controller.signal)
      .then(({ orders }) => { if (!controller.signal.aborted) setOrders(orders) })
      .catch((reason) => { if (!controller.signal.aborted) setLoadError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, revision])

  function reload() {
    setOrders(null)
    setLoadError('')
    setRevision((value) => value + 1)
  }

  async function save(scope: ResourceScope, previous: string[], next: string[]) {
    const { order } = await adminRequest<{ order: string[] }>(endpoint, { scope, previous, order: next })
    setOrders((current) => ({ ...current, [scope]: order }))
  }

  return { orders, loadError, reload, save }
}
