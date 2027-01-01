/** 从当前管理后端读取某一模块的类别，并为页面维护选中项。 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { uncategorizedCategoryId, uncategorizedResourceFilter, type ResourceCategory, type ResourceCategoryScope } from '@/lib/resource-categories'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'

export type CategoryResponse = { categories: ResourceCategory[] }

export function useResourceCategories(scope: ResourceCategoryScope, resourceName: string) {
  const { request: adminRequest } = useCollectionBackend()
  const endpoint = `/catalog/resource-categories?scope=${scope}`
  const [categories, setCategories] = useState<ResourceCategory[] | null>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [selection, select] = useState<string | null>(null)
  const isUncategorized = selection === uncategorizedCategoryId
  const category = categories?.find(({ id }) => id === selection)
  const selectedId = isUncategorized ? uncategorizedCategoryId : category?.id ?? null
  const allLabel = `所有${resourceName}`
  const uncategorizedLabel = `未分类${resourceName}`
  const title = category?.title ?? (isUncategorized ? uncategorizedLabel : allLabel)
  const members = useMemo(() => category ? new Set(category.items) : null, [category])
  const isUncategorizedItem = useMemo(() => uncategorizedResourceFilter(categories), [categories])
  const includesItem = useCallback((id: string) => isUncategorized ? isUncategorizedItem(id) : members?.has(id) ?? true,
    [isUncategorized, isUncategorizedItem, members])

  useEffect(() => {
    const controller = new AbortController()
    adminRequest<CategoryResponse>(endpoint, undefined, controller.signal).then(({ categories }) => {
      if (!controller.signal.aborted) setCategories(categories)
    }).catch((reason) => {
      if (!controller.signal.aborted) setError(errorMessage(reason))
    })
    return () => controller.abort()
  }, [adminRequest, endpoint, revision])

  function retry() {
    setError('')
    setRevision((current) => current + 1)
  }

  function reload() {
    setCategories(null)
    retry()
  }

  function replace(next: ResourceCategory[], createdId?: string) {
    setCategories(next)
    select((current) => createdId ?? (current === uncategorizedCategoryId || next.some(({ id }) => id === current) ? current : null))
  }

  function update(category: ResourceCategory) {
    setCategories((current) => current?.map((row) => row.id === category.id ? category : row) ?? null)
  }

  async function addItem(itemId: string) {
    if (!category) return
    const query = new URLSearchParams({ scope, id: category.id })
    const result = await adminRequest<{ category: ResourceCategory }>(`/catalog/resource-category-items?${query}`, { itemId })
    update(result.category)
  }

  return { scope, endpoint, categories, category, members, selectedId, allLabel, uncategorizedLabel, title,
    isUncategorized, isUncategorizedItem, includesItem, error, retry, reload, select, replace, update, addItem }
}

export type ResourceCategoryBrowser = ReturnType<typeof useResourceCategories>
