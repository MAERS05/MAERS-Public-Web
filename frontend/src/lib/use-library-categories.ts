/** 将已解锁的类别合并到当前模块的公开索引，并按可见类别筛选。 */

import { useMemo, useState } from 'react'
import { isResourceCategoryIndex, resourceCategoryFilter, uncategorizedCategoryId, type ResourceCategory, type ResourceCategoryScope } from './resource-categories'
import { useLibrary } from './use-library'
import type { TagCategory } from './tag-categories'
import { useViewerAccess } from './viewer-access'
import { mergeViewerCollections } from './viewer-collections'

const emptyCategories: ResourceCategory[] = []

export function useLibraryCategories<T = unknown>(scope: ResourceCategoryScope) {
  const { data, error, retry } = useLibrary('library/resource-categories.json', isResourceCategoryIndex)
  const { access: { categories: unlocked } } = useViewerAccess()
  const published = data?.[scope] ?? emptyCategories
  const categories = useMemo(() => published.flatMap((category) => {
    if (!category.locked) return [category]
    const opened = unlocked.get(`${scope}/${category.id}`)
    return opened ? [opened.category] : []
  }), [published, scope, unlocked])
  const unlockedData = useMemo(() => published.flatMap(({ id, locked }) => {
    const opened = locked && unlocked.get(scope + '/' + id)
    return opened ? [opened.data as T] : []
  }), [published, scope, unlocked])
  const loading = !data && !error
  const [selected, setSelected] = useState<{ view: 'categories' | 'all' | 'favorites'; id?: string } | null>(null)
  const view = selected?.view ?? (loading || categories.length ? 'categories' : 'all')
  const selection = selected?.id
  const category = selection ? categories.find(({ id }) => id === selection) : undefined
  const isUncategorized = selection === uncategorizedCategoryId
  const categoryFilter = useMemo(() => resourceCategoryFilter(data ? categories : null, selection), [data, categories, selection])
  const categoryLabel = isUncategorized ? '未分类' : `${category ? 1 : categories.length}类`
  const emptyCategory = category?.items.length === 0

  function setView(value: string) {
    if (value === 'categories' || value === 'all' || value === 'favorites') setSelected({ view: value })
  }

  function setCategory(id: string | undefined) {
    setSelected({ view: view === 'favorites' ? 'favorites' : 'all', id })
  }

  function openCategory(category: ResourceCategory) {
    setSelected({ view: 'all', id: category.id })
  }

  return { categories, loading, error, retry, view, setView, category, setCategory, categoryLabel, categoryFilter, emptyCategory, openCategory, isUncategorized,
    showIndex: view === 'categories', unlockedData }
}

export function useAccessibleLibrary<Library extends { tagCategories?: TagCategory[] }, Item extends { id: string }>(
  publicData: Library | null, unlockedData: readonly Library[],
  selectItems: (library: Library) => Item[],
) {
  return useMemo(() => mergeViewerCollections(publicData, unlockedData, selectItems), [publicData, unlockedData, selectItems])
}
