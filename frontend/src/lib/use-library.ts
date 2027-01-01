/** 按公布的索引地址读取并校验数据，在同一页面复用公开请求。 */

import { useEffect, useMemo, useState } from 'react'
import { protectedAssetUrl } from './protected-category'
import { isResourceFavorites, resourceFavoritesAsset } from './resource-favorites'
import type { ResourceCategoryScope } from './resource-categories'
import { useViewerAccess } from './viewer-access'
import { applyFavoriteOverrides, useViewerFavorites } from './viewer-favorites'

export const libraryAsset = (source: string) => /^https?:\/\//i.test(source) ? source : protectedAssetUrl(source) ?? import.meta.env.BASE_URL + source

type LibraryMessages = { unavailable: string; invalid: string; failed: string }
const libraryMessages: LibraryMessages = {
  unavailable: '暂时无法读取内容，请重试。',
  invalid: '内容索引格式不正确，请检查数据文件。',
  failed: '内容读取失败，请重试。',
}
type IndexRequest = { pending: Promise<unknown>; data?: unknown }
const publicIndexes = new Map<string, IndexRequest>()

async function requestIndex(url: string, unavailable: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error(unavailable)
  return response.json()
}

function publicIndex(url: string, unavailable: string) {
  const cached = publicIndexes.get(url)
  if (cached) return cached
  const entry: IndexRequest = { pending: requestIndex(url, unavailable) }
  publicIndexes.set(url, entry)
  // 保留成功结果跨页面复用，失败的请求要从缓存移除才能重试。
  void entry.pending.then((data) => { entry.data = data }, () => {
    if (publicIndexes.get(url) === entry) publicIndexes.delete(url)
  })
  return entry
}

export function useLibrary<T>(file: string, validate: (value: unknown) => value is T, messages = libraryMessages) {
  const url = libraryAsset(file)
  const cacheable = url === import.meta.env.BASE_URL + file
    && (file === 'gallery/index.json' || /^library\/[a-z0-9-]+\.json$/.test(file))
  const [data, setData] = useState<T | null>(() => {
    const cached = cacheable ? publicIndexes.get(url)?.data : undefined
    return cached !== undefined && validate(cached) ? cached : null
  })
  const [revision, setRevision] = useState(0)
  const requestKey = useMemo(() => ({ url, cacheable, validate, messages, revision }),
    [url, cacheable, validate, messages, revision])
  // 只显示当前请求的错误，重试或切换索引时立即进入新的读取状态。
  const [failure, setFailure] = useState<{ request: typeof requestKey; message: string } | null>(null)
  const error = failure?.request === requestKey ? failure.message : ''
  useEffect(() => {
    const { url, cacheable, validate, messages } = requestKey
    const controller = new AbortController()
    const shared = cacheable ? publicIndex(url, messages.unavailable) : undefined
    const request = shared?.pending ?? requestIndex(url, messages.unavailable, controller.signal)
    void request
      .then((value) => {
        if (!validate(value)) {
          if (shared && publicIndexes.get(url) === shared) publicIndexes.delete(url)
          throw new Error(messages.invalid)
        }
        if (!controller.signal.aborted) setData(value)
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setFailure({ request: requestKey, message: reason instanceof Error ? reason.message : messages.failed })
      })
    return () => controller.abort()
  }, [requestKey])
  function retry() {
    if (cacheable) publicIndexes.delete(url)
    setRevision((value) => value + 1)
  }
  return { data, error, retry }
}

export function useLibraryFavorites(scope: Exclude<ResourceCategoryScope, 'photos'>) {
  const { data, error, retry } = useLibrary(resourceFavoritesAsset, isResourceFavorites)
  const { access: { categories } } = useViewerAccess()
  const { favorites: localFavorites, overrides, refresh } = useViewerFavorites()
  const scopeOverrides = overrides[scope]
  // 列表与按钮分别计算。已解锁资料可显示收藏状态，公开收藏视图依据可发布条目。
  const favorites = useMemo(() => {
    const ids = applyFavoriteOverrides((localFavorites ?? data)?.[scope] ?? [], scopeOverrides)
    for (const [key, entry] of categories) {
      if (key.startsWith(`${scope}/`)) for (const id of entry.category.items) ids.delete(id)
    }
    return ids
  }, [localFavorites, data, categories, scope, scopeOverrides])
  const statusFavorites = useMemo(() => {
    if (localFavorites) return applyFavoriteOverrides(localFavorites[scope] ?? [], scopeOverrides)
    const ids = new Set(data?.[scope] ?? [])
    for (const [key, entry] of categories) {
      if (!key.startsWith(`${scope}/`)) continue
      const privateIds = (entry.data as { favoriteIds?: string[] })?.favoriteIds
      if (Array.isArray(privateIds)) for (const id of privateIds) ids.add(id)
    }
    return applyFavoriteOverrides(ids, scopeOverrides)
  }, [localFavorites, data, categories, scope, scopeOverrides])
  return { favorites, statusFavorites, error: localFavorites ? '' : error,
    retry: () => { retry(); refresh() }, loading: !localFavorites && !data && !error }
}
