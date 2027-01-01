/** 显示网站图标，并对外链加载失败提供默认图标。 */

import { useState } from 'react'
import { proxiedImageSources } from '@/lib/image-proxy'
import { websiteUrl } from '@/lib/space'
import { WebsiteWindowIcon } from './website-window-icon'

export function WebsiteIcon({ icon }: { icon: string }) {
  const [failed, setFailed] = useState<string[]>([])
  const source = websiteUrl(icon)
  const current = source ? proxiedImageSources(source.href).find((url) => !failed.includes(url)) : undefined
  return <span className="website-icon flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-muted">
    {current ? <img src={current} alt="" width={28} height={28} className="object-contain" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed((urls) => [...urls, current])} /> : <WebsiteWindowIcon aria-hidden="true" className="size-5 text-muted-foreground" />}
  </span>
}
