/** 本机收藏写入站主资料索引，线上访客收藏保存在当前浏览器。 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AdminError, adminRequest, connectAdmin, errorMessage } from '@/admin/api'
import { openAdminEntry } from '@/admin/unlock'
import { PasswordPrompt } from '@/components/password-prompt'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { isResourceFavorites, resourceFavoritesChangedEvent, type ResourceFavorites } from '@/lib/resource-favorites'
import { resourceCategoryScopes } from '@/lib/resource-categories'
import { changeFavoriteOverride, isLocalFavoriteHost, ViewerFavoritesContext, type FavoriteChange, type FavoriteOverrides } from '@/lib/viewer-favorites'

const endpoint = '/catalog/resource-favorites'
const visitorFavoritesKey = 'maers:viewer-favorites:overrides:v1'

function browserOverrides(): FavoriteOverrides {
  try {
    const stored = localStorage.getItem(visitorFavoritesKey)
    if (stored !== null) {
      const value: unknown = JSON.parse(stored)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const result: FavoriteOverrides = {}
        for (const scope of resourceCategoryScopes) {
          const choices = (value as FavoriteOverrides)[scope]
          if (choices && typeof choices === 'object' && !Array.isArray(choices)) {
            result[scope] = Object.fromEntries(Object.entries(choices).filter(([, saved]) => typeof saved === 'boolean'))
          }
        }
        return result
      }
    }
    return {}
  } catch { return {} }
}

function favoriteResult(result: { favorites: ResourceFavorites }) {
  if (!isResourceFavorites(result.favorites)) throw new Error('收藏记录格式不正确')
  return result.favorites
}

async function requestFavorites(change?: FavoriteChange, signal?: AbortSignal) {
  if (!isLocalFavoriteHost(window.location.hostname)) throw new Error('收藏只能在本机观看端修改')
  const deadline = AbortSignal.timeout(6_000)
  try {
    await connectAdmin(signal ? AbortSignal.any([signal, deadline]) : deadline)
  } catch (reason) {
    if (reason instanceof AdminError || signal?.aborted) throw reason
    throw new Error('无法连接本机后台，请确认 Maersy.exe 已运行。')
  }
  return favoriteResult(await adminRequest<{ favorites: ResourceFavorites }>(endpoint, change, signal))
}

export function ViewerFavoritesProvider({ children }: { children: ReactNode }) {
  const local = isLocalFavoriteHost(window.location.hostname)
  const [favorites, setFavorites] = useState<ResourceFavorites | null>(null)
  const [overrides, setOverrides] = useState<FavoriteOverrides>(() => local ? {} : browserOverrides())
  const [failure, setFailure] = useState('')
  const [unlockRequired, setUnlockRequired] = useState(false)
  const visitor = useRef(overrides)
  const queue = useRef<FavoriteChange[]>([])
  const writing = useRef(false)
  const blocked = useRef(false)
  const readRevision = useRef(0)
  const queuedRefresh = useRef(false)

  const refresh = useCallback((signal?: AbortSignal) => {
    if (!local) return
    if (queue.current.length || writing.current) { queuedRefresh.current = true; return }
    const revision = ++readRevision.current
    // The published index remains available when local management is locked or offline.
    void requestFavorites(undefined, signal).then((result) => {
      if (revision === readRevision.current && !signal?.aborted) setFavorites(result)
    }).catch(() => {})
  }, [local])

  useEffect(() => {
    if (!local) {
      const update = (event: StorageEvent) => {
        if (event.key !== visitorFavoritesKey && event.key !== null) return
        visitor.current = browserOverrides()
        setOverrides(visitor.current)
      }
      window.addEventListener('storage', update)
      return () => window.removeEventListener('storage', update)
    }
    const controller = new AbortController()
    const update = () => refresh(controller.signal)
    update()
    window.addEventListener('focus', update)
    import.meta.hot?.on(resourceFavoritesChangedEvent, update)
    return () => {
      controller.abort()
      window.removeEventListener('focus', update)
      import.meta.hot?.off(resourceFavoritesChangedEvent, update)
    }
  }, [local, refresh])

  useEffect(() => {
    if (!failure) return
    const timer = window.setTimeout(() => setFailure(''), 5000)
    return () => window.clearTimeout(timer)
  }, [failure])

  function updatePending() {
    setOverrides(queue.current.reduce<FavoriteOverrides>(changeFavoriteOverride, {}))
  }

  async function flush() {
    if (writing.current || blocked.current) return
    writing.current = true
    ++readRevision.current
    try {
      while (queue.current.length) {
        const change = queue.current[0]
        try {
          setFavorites(await requestFavorites(change))
        } catch (reason) {
          if (reason instanceof AdminError && reason.code === 'private_admin_required') {
            blocked.current = true
            setUnlockRequired(true)
            break
          }
          setFailure(errorMessage(reason))
          queuedRefresh.current = true
        }
        queue.current.shift()
        updatePending()
      }
    } finally {
      writing.current = false
      if (!queue.current.length && queuedRefresh.current) { queuedRefresh.current = false; refresh() }
    }
  }

  function save(change: FavoriteChange, onSaved?: () => void) {
    if (local) {
      queue.current.push(change)
      updatePending()
      void flush()
    } else {
      visitor.current = changeFavoriteOverride(visitor.current, change)
      setOverrides(visitor.current)
      try { localStorage.setItem(visitorFavoritesKey, JSON.stringify(visitor.current)) }
      catch { setFailure('浏览器无法保存收藏状态。') }
    }
    onSaved?.()
  }

  return <ViewerFavoritesContext.Provider value={{ favorites, overrides, refresh, save }}>
    {children}
    {unlockRequired ? <PasswordPrompt title="验证管理主密码" label="主密码" submitLabel="确认收藏操作"
      onCancel={() => { queue.current = []; blocked.current = false; setUnlockRequired(false); updatePending(); refresh() }}
      onUnlock={async (password) => {
        const entry = await openAdminEntry({ password })
        if (entry.phase !== 'ready') throw new Error('请先在本机后台完成主密码设置。')
        blocked.current = false
        setUnlockRequired(false)
        void flush()
      }} /> : null}
    {failure ? <div className="pointer-events-none fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-40 flex justify-center">
      <Alert variant="destructive" className="viewer-favorites-alert w-fit rounded-xl border-border bg-popover px-3 py-2 shadow-md">
        <AlertTitle>收藏未保存</AlertTitle><AlertDescription>{failure}</AlertDescription>
      </Alert>
    </div> : null}
  </ViewerFavoritesContext.Provider>
}
