/** 资源类别归属草稿，以当前读取的类别和正在编辑的资源为基线。 */

import { useMemo, useState } from 'react'
import type { ResourceCategory } from '@/lib/resource-categories'
import { useCollectionBackend } from './collection-backend'
import type { ResourceCategoryBrowser } from './use-resource-categories'

export function useCategorySelection(targetId: string | null, browser: ResourceCategoryBrowser) {
  const { request: adminRequest } = useCollectionBackend()
  const categories = browser.categories
  const baseline = useMemo(() => new Set(targetId && categories ? categories.filter((category) => category.items.includes(targetId)).map(({ id }) => id) : []),
    [targetId, categories])
  const [draft, setDraft] = useState<{ baseline: Set<string>; selection: Set<string> } | null>(null)
  const selection = draft?.baseline === baseline ? draft.selection : baseline

  const dirty = Boolean(targetId) && (selection.size !== baseline.size || [...selection].some((id) => !baseline.has(id)))

  function toggle(categoryId: string, include: boolean) {
    if (!targetId) return
    setDraft((current) => {
      const next = new Set(current?.baseline === baseline ? current.selection : baseline)
      if (include) next.add(categoryId)
      else next.delete(categoryId)
      return { baseline, selection: next }
    })
  }

  function reset() {
    setDraft(null)
  }

  async function save() {
    if (!targetId || !categories || !dirty) return false
    let working = [...categories]
    let changed = false
    const next = new Set(selection)
    try {
      for (const category of categories) {
        const was = baseline.has(category.id)
        const want = next.has(category.id)
        if (was === want) continue
        if (want) {
          const query = new URLSearchParams({ scope: browser.scope, id: category.id })
          const result = await adminRequest<{ category: ResourceCategory; categories?: ResourceCategory[] }>(`/catalog/resource-category-items?${query}`, { itemId: targetId })
          working = result.categories ?? working.map((row) => row.id === category.id ? result.category ?? row : row)
        } else {
          const result = await adminRequest<{ categories: ResourceCategory[] }>(`/catalog/resource-categories?scope=${browser.scope}`, {
            id: category.id, previous: category, data: { items: category.items.filter((id) => id !== targetId) },
          })
          working = result.categories
        }
        changed = true
      }
    } catch (reason) {
      if (changed) browser.replace(working)
      throw reason
    }
    if (changed) browser.replace(working)
    setDraft((current) => current?.baseline === baseline ? null : current)
    return changed
  }

  return { selection, dirty, toggle, reset, save }
}

export type CategorySelection = ReturnType<typeof useCategorySelection>
