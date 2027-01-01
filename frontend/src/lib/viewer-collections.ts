/** 合并公开与解锁资料，按稳定的资源标识去重。 */

import type { TagCategory } from './tag-categories.ts'

type TaggedLibrary = { tagCategories?: TagCategory[] }

export function mergeViewerCollections<Library extends TaggedLibrary, Item extends { id: string }>(
  publicData: Library | null, unlocked: readonly Library[], selectItems: (library: Library) => Item[],
) {
  const available = publicData ? [publicData, ...unlocked] : unlocked
  if (!available.length) return null

  const items = new Map<string, Item>()
  for (const library of available) {
    for (const item of selectItems(library)) {
      if (!items.has(item.id)) items.set(item.id, item)
    }
  }
  return { items: [...items.values()], tagCategories: available.flatMap((library) => library.tagCategories ?? []) }
}
