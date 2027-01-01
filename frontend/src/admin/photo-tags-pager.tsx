/** 在同一编辑弹窗中切换照片，共享受未保存修改约束的导航。 */

import { memo, useEffect, useId, useState } from 'react'
import { LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { GalleryImage } from '@/components/gallery-image'
import type { GalleryPhotoDetails } from '@/lib/gallery-types'
import { photoDisplayName } from '@/lib/photo-name'
import type { TagCategory } from '@/lib/tag-categories'
import { PhotoTagsEditor } from './photo-tags-editor'
import { useCollectionBackend } from './collection-backend'
import type { AlbumPhoto } from './album-photos'
import { ResourceEditorActions, ResourceEditorPager } from './resource-editor-pager'
import type { ResourceCategoryBrowser } from './use-resource-categories'

export function PhotoTagsPager({ photos, photo, tagGroups, categoryBrowser, dirty, saving, onBeforeNavigate, onNavigate, onDelete, onSaved, onDirty, onSaving }: {
  photos: AlbumPhoto[]; photo: AlbumPhoto; tagGroups: TagCategory[]; dirty: boolean; saving: boolean
  categoryBrowser: ResourceCategoryBrowser
  onBeforeNavigate: () => boolean; onNavigate: (id: string) => void
  onDelete: () => void
  onSaved: (id: string, details: GalleryPhotoDetails) => void
  onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void
}) {
  const formId = useId()
  const [readyPhotoId, setReadyPhotoId] = useState<string | null>(null)
  const loading = readyPhotoId !== photo.id

  return <ResourceEditorPager items={photos} itemId={photo.id} label="照片" unit="张" disabled={saving}
    onBeforeNavigate={onBeforeNavigate} onNavigate={(id) => { setReadyPhotoId(null); onNavigate(id) }}>
    <PhotoEditorPage photo={photo} formId={formId} tagGroups={tagGroups} categoryBrowser={categoryBrowser} onDirty={onDirty} onSaving={onSaving} onSaved={onSaved} onReady={setReadyPhotoId} />
    <ResourceEditorActions>
      <Button type="submit" form={formId} size="touch" disabled={loading || !dirty || saving}>
        {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
        {saving ? '正在保存' : '保存资料'}
      </Button>
      <Button type="button" variant="destructive-link" size="sm" disabled={loading || saving} onClick={onDelete}>删除图片</Button>
    </ResourceEditorActions>
  </ResourceEditorPager>
}

const PhotoEditorPage = memo(function PhotoEditorPage({ photo, formId, tagGroups, categoryBrowser, onDirty, onSaving, onSaved, onReady }: {
  photo: AlbumPhoto; formId: string; tagGroups: TagCategory[]
  categoryBrowser: ResourceCategoryBrowser
  onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void
  onSaved: (id: string, details: GalleryPhotoDetails) => void; onReady: (id: string) => void
}) {
  const { asset: adminLibraryAsset } = useCollectionBackend()
  const [ready, setReady] = useState(!photo.thumb)
  useEffect(() => { if (ready) onReady(photo.id) }, [ready, photo.id, onReady])

  return <>
    {!ready ? <div className="admin-photo-loading" role="status" aria-label="正在加载图片"><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></div> : null}
    <div className="admin-photo-editor-content" data-ready={ready} aria-hidden={!ready || undefined} inert={!ready}>
      <header className="admin-photo-editor-heading"><h2>编辑图片</h2><p>{photoDisplayName(photo.name)}</p></header>
      <div className="admin-photo-tag-preview"><GalleryImage photo={photo} title={photoDisplayName(photo.name)} format="webp" asset={adminLibraryAsset} eager onReady={() => setReady(true)} /></div>
      {ready ? <PhotoTagsEditor photo={photo} formId={formId} active tagGroups={tagGroups} categoryBrowser={categoryBrowser} onDirty={onDirty} onSaving={onSaving} onSaved={(details) => onSaved(photo.id, details)} /> : null}
    </div>
  </>
})
