/** 收藏覆盖值记录访客的明确操作，并叠加到站主发布的初始状态。 */

import { createContext, useContext } from 'react'
import type { ResourceCategoryScope } from './resource-categories'
import type { ResourceFavorites } from './resource-favorites'

export type FavoriteChange = { scope: ResourceCategoryScope; id: string; saved: boolean }
export type FavoriteOverrides = Partial<Record<ResourceCategoryScope, Record<string, boolean>>>

type ViewerFavorites = {
  favorites: ResourceFavorites | null
  overrides: FavoriteOverrides
  refresh: () => void
  save: (change: FavoriteChange, onSaved?: () => void) => void
}

export function isLocalFavoriteHost(hostname: string) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(hostname)
}

export const ViewerFavoritesContext = createContext<ViewerFavorites>({
  favorites: null, overrides: {}, refresh: () => {}, save: () => {},
})

export function changeFavoriteOverride(overrides: FavoriteOverrides, { scope, id, saved }: FavoriteChange): FavoriteOverrides {
  return { ...overrides, [scope]: { ...overrides[scope], [id]: saved } }
}

export function applyFavoriteOverrides(defaults: Iterable<string>, overrides?: Record<string, boolean>) {
  const result = new Set(defaults)
  for (const [id, saved] of Object.entries(overrides ?? {})) {
    if (saved) result.add(id)
    else result.delete(id)
  }
  return result
}

export function useViewerFavorites() {
  return useContext(ViewerFavoritesContext)
}
