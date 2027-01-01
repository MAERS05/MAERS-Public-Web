/** 图库管理的图片网格，供相册浏览和选中图片后编辑。 */

import type { ReactNode } from 'react'
import { ImagesIcon } from 'lucide-react'
import { GalleryImage } from '@/components/gallery-image'
import type { GalleryPhoto, GalleryPhotoDetails } from '@/lib/gallery-types'
import { photoDisplayName } from '@/lib/photo-name'
import type { TagCategory } from '@/lib/tag-categories'
import { PhotoUpload } from './photo-upload'
import { useCollectionBackend } from './collection-backend'
import { AdminResourceGrid, AdminResourceList } from './resource-browser'

export type AlbumPhoto = GalleryPhotoDetails & Pick<GalleryPhoto, 'id' | 'thumb' | 'src'>
  & Partial<Pick<GalleryPhoto, 'width' | 'height'>>

export function AlbumPhotos({ categoryId, uncategorized, photos, query, busy, tagCategories, onUploaded, onBusy, onEdit, toolbar }: {
  categoryId?: string; uncategorized: boolean; photos: AlbumPhoto[]; busy: boolean; onUploaded: () => void
  onBusy: (busy: boolean) => void; onEdit: (id: string) => void
  query: string; tagCategories?: readonly TagCategory[]; toolbar: ReactNode
}) {
  const { asset: adminLibraryAsset } = useCollectionBackend()
  return <>
    {uncategorized ? <div className="flex flex-wrap items-center gap-3">{toolbar}</div>
      : <PhotoUpload categoryId={categoryId} disabled={busy} onUploaded={onUploaded} onBusy={onBusy}>{toolbar}</PhotoUpload>}
    <AdminResourceList key={query} label="照片列表">
      <AdminResourceGrid layout="photos" items={photos} uncategorized={uncategorized} title={(photo) => photoDisplayName(photo.name)}
        tagCategories={tagCategories}
        cover={(photo) => <GalleryImage photo={photo} title="" format="webp" asset={adminLibraryAsset} />} onEdit={(photo) => onEdit(photo.id)}
        disabled={busy} empty={query ? '没有匹配的照片' : uncategorized ? '没有未分类照片' : categoryId ? '相册里还没有照片' : '还没有照片'} icon={ImagesIcon} unit="张" />
    </AdminResourceList>
  </>
}
