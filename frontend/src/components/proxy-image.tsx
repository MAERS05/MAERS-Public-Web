/** 先显示来源图片，失败后再尝试同站图片代理。 */

import { useState, type ComponentProps, type ReactNode } from 'react'
import { proxiedImageSources } from '@/lib/image-proxy'

export function ProxyImage({ src, fallback = null, onError, ...props }: Omit<ComponentProps<'img'>, 'src'> & {
  src?: string | null
  fallback?: ReactNode
}) {
  const [failed, setFailed] = useState<string[]>([])
  const current = proxiedImageSources(src).find((url) => !failed.includes(url))
  if (!current) return <>{fallback}</>
  return <img {...props} src={current} onError={(event) => {
    setFailed((urls) => [...urls, current])
    onError?.(event)
  }} />
}
