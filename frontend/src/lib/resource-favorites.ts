/** 本机后台、观看端和发布产物共用的收藏索引格式。 */

import { resourceCategoryScopes, type ResourceCategoryScope } from './resource-categories.ts'

export type ResourceFavorites = Partial<Record<ResourceCategoryScope, string[]>>

export const resourceFavoritesAsset = 'library/resource-favorites.json'
export const resourceFavoritesChangedEvent = 'maers:resource-favorites-changed'

export function isResourceFavorites(value: unknown): value is ResourceFavorites {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value!).every(([scope, ids]) => resourceCategoryScopes.some((key) => key === scope)
      && Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id.trim()) && new Set(ids).size === ids.length)
}
