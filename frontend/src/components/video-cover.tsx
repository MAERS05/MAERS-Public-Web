/** 视频列表通用的封面显示和图片缺失占位。 */

import { useState } from 'react'
import { VideoIcon } from 'lucide-react'
import { bilibiliCoverUrl, douyinCoverUrl, localMediaCover, youtubeCoverUrl } from '@/lib/audiovisual'
import { proxiedImageSources } from '@/lib/image-proxy'
import { libraryAsset } from '@/lib/use-library'
import { cn } from '@/lib/utils'

export function VideoCover({ cover, className, eager = false }: { cover: unknown; className?: string; eager?: boolean }) {
  const local = localMediaCover('video', cover)
  const source = local ? libraryAsset(local) : bilibiliCoverUrl(cover) ?? douyinCoverUrl(cover) ?? youtubeCoverUrl(cover)
  const [failed, setFailed] = useState<string[]>([])
  const current = proxiedImageSources(source).find((url) => !failed.includes(url))
  return <span className={cn('grid aspect-video place-items-center overflow-hidden rounded-lg bg-muted', className)} data-detail-cover>
    {current
      ? <img src={current} alt="" width={320} height={180} className="size-full object-cover" loading={eager ? 'eager' : 'lazy'} decoding="async" referrerPolicy="no-referrer" onError={() => setFailed((urls) => [...urls, current])} />
      : <VideoIcon aria-hidden="true" className="size-6 text-muted-foreground" />}
  </span>
}
