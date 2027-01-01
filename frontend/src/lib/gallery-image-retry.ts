/** 失败的图片按地址订阅重试，同一地址加载成功时通知其他视图。 */

import { useEffect, useState } from 'react'

// Only failed previews subscribe. A successful load in the grid, dialog or lightbox can restore them.
const retries = new Map<string, Set<() => void>>()

export function reportGalleryImageLoad(url: string) {
  retries.get(url)?.forEach((retry) => retry())
}

export function useGalleryImageRetry(url: string) {
  const [failure, setFailure] = useState<{ url: string; status: 'waiting' | 'retrying' | 'failed' }>()
  const status = failure?.url === url ? failure.status : undefined

  useEffect(() => {
    if (status !== 'waiting' && status !== 'failed') return
    const retry = () => setFailure({ url, status: 'retrying' })
    const listeners = retries.get(url) ?? new Set<() => void>()
    retries.set(url, listeners)
    listeners.add(retry)
    const timer = status === 'waiting' ? window.setTimeout(retry, 800) : undefined
    window.addEventListener('online', retry)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('online', retry)
      listeners.delete(retry)
      if (!listeners.size) retries.delete(url)
    }
  }, [status, url])

  function onLoad() {
    if (failure) setFailure(undefined)
    reportGalleryImageLoad(url)
  }

  function onError() {
    setFailure({ url, status: status === 'retrying' ? 'failed' : 'waiting' })
  }

  return { status, onLoad, onError }
}
