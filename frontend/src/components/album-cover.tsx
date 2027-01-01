/** 相册封面选图、裁切和图片失败时的占位共用组件。 */

import { useState } from 'react'
import { ImageIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { GalleryImage } from '@/components/gallery-image'
import type { GalleryPhoto } from '@/lib/gallery-types'
import { proxiedImageSources } from '@/lib/image-proxy'
import type { CoverPosition } from '@/lib/resource-categories'
import { libraryAsset } from '@/lib/use-library'

export function AlbumCover({ photo, coverImage, position, title, count, eager = false }: {
  photo?: GalleryPhoto; coverImage?: string; position?: CoverPosition; title: string; count?: number; eager?: boolean
}) {
  const [failed, setFailed] = useState<string[]>([])
  const src = coverImage && libraryAsset(coverImage)
  const current = proxiedImageSources(src).find((url) => !failed.includes(url))
  const style = position && { objectPosition: `${position.x}% ${position.y}%` }
  return <span className="album-cover" data-detail-cover>
    {current ? <img src={current} alt={title} style={style} loading={eager ? 'eager' : 'lazy'} decoding="async" onError={() => setFailed((urls) => [...urls, current])} />
      : photo ? <GalleryImage key={photo.id} photo={photo} title={title} format="avif" eager={eager} style={style} />
      : <span className="gallery-image-error"><ImageIcon aria-hidden="true" /><span>暂无照片</span></span>}
    {count !== undefined ? <Badge variant="secondary" className="album-count">{count} 张</Badge> : null}
  </span>
}
