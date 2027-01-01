/** 用类别统一的目标位置和尺寸显示手选或自动封面。 */

import { ImageIcon } from 'lucide-react'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { proxiedImageSources } from '@/lib/image-proxy'
import type { CoverPosition } from '@/lib/resource-categories'

export function CategoryCover({ sources, position, countLabel }: {
  sources: readonly (string | undefined)[]; position?: CoverPosition; countLabel?: string
}) {
  const [failed, setFailed] = useState<string[]>([])
  const current = proxiedImageSources(...sources).find((url) => !failed.includes(url))
  return <span className="album-cover" data-detail-cover>
    {current
      ? <img src={current} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
        style={position && { objectPosition: `${position.x}% ${position.y}%` }}
        onError={() => setFailed((urls) => [...urls, current])} />
      : <span className="gallery-image-error"><ImageIcon aria-hidden="true" /><span>暂无封面</span></span>}
    {countLabel ? <Badge variant="secondary" className="album-count">{countLabel}</Badge> : null}
  </span>
}
