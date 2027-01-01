/** 图库图片的原生加载、占位与重试反馈，供预览和详情共用。 */

import type { CSSProperties } from 'react'
import { ImageOffIcon } from 'lucide-react'
import { useGalleryImageRetry } from '@/lib/gallery-image-retry'
import type { GalleryPhoto } from '@/lib/gallery-types'
import { libraryAsset } from '@/lib/use-library'

export function GalleryImage({ photo, title, format, eager = false, onReady, onDimensions, asset = libraryAsset, style }: {
  photo: Pick<GalleryPhoto, 'thumb' | 'src'> & Partial<Pick<GalleryPhoto, 'width' | 'height'>>
  title: string; format: 'webp' | 'avif'; eager?: boolean
  onReady?: () => void
  onDimensions?: (width: number, height: number) => void
  asset?: (source: string) => string
  style?: CSSProperties
}) {
  const source = format === 'avif' ? photo.src : photo.thumb
  const url = source ? asset(source) : ''
  const { status, onLoad, onError } = useGalleryImageRetry(url)
  if (status === 'waiting') return <span className="gallery-image-error" aria-busy="true" />
  if (!url || status === 'failed') {
    return <span className="gallery-image-error" role="img" aria-label={title ? `${title}，图片暂时无法读取` : '图片暂时无法读取'}><ImageOffIcon aria-hidden="true" /><span>图片暂时无法读取</span></span>
  }
  return <img
    src={url}
    alt={title}
    style={style}
    width={photo.width || undefined}
    height={photo.height || undefined}
    loading={eager ? 'eager' : 'lazy'}
    decoding="async"
    onLoad={(event) => {
      onLoad()
      const image = event.currentTarget
      if (image.naturalWidth && image.naturalHeight) onDimensions?.(image.naturalWidth, image.naturalHeight)
      if (onReady) void image.decode().then(onReady, onReady)
    }}
    onError={() => {
      onError()
      if (status === 'retrying') onReady?.()
    }}
  />
}
