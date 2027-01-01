/** 协调相册选择、搜索与照片编辑，并刷新上传后的图库索引。 */

import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { LoaderCircleIcon, TagsIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { comparePhotoDates, type GalleryData, type GalleryPhotoDetails } from '@/lib/gallery-types'
import { orderResources } from '@/lib/resource-order'
import { photoSearchText, searchLabels } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, isTagCatalog, type TagCatalog } from '@/lib/tag-categories'
import { photoDisplayName } from '@/lib/photo-name'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminNotice } from './admin-ui'
import { AlbumPhotos, type AlbumPhoto } from './album-photos'
import { PhotoTagsPager } from './photo-tags-pager'
import { AdminLibraryHeading, AdminResourceSearch, type AutoTagPreference } from './resource-browser'
import { CategoryItemOrderButton, ResourceCategoryManager } from './resource-category-manager'
import { ResourceOrderButton } from './resource-order'
import { useResourceOrders } from './use-resource-orders'
import { TagCategoryManager } from './tag-category-manager'
import { useResourceCategories } from './use-resource-categories'

export function AlbumsManager({ onDirty, autoTags }: {
  onDirty: (value: boolean) => void; autoTags: AutoTagPreference
}) {
  const { request: adminRequest, asset: adminLibraryAsset, readIndex, online } = useCollectionBackend()
  const [data, setData] = useState<GalleryData | null>(null)
  const [search, setSearch] = useState('')
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [categoryDirty, setCategoryDirty] = useState(false)
  const [photoId, setPhotoId] = useState<string | null>(null)
  const [photoDirty, setPhotoDirty] = useState(false)
  const [photoSaving, setPhotoSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<AlbumPhoto | null>(null)
  const [photoDeleting, setPhotoDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [tagging, setTagging] = useState(false)
  const [tagCatalog, setTagCatalog] = useState<TagCatalog | null>(null)
  const [tagError, setTagError] = useState('')
  const [tagReload, setTagReload] = useState(0)
  const [tagDirty, setTagDirty] = useState(false)
  const [tagSaving, setTagSaving] = useState(false)
  const ordering = useResourceOrders()
  const browser = useResourceCategories('photos', '照片')
  const busy = photoSaving || photoDeleting || uploading || tagSaving
  useEffect(() => { onDirty(categoryDirty || photoDirty || tagDirty || busy) }, [categoryDirty, photoDirty, tagDirty, busy, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])

  useEffect(() => {
    const controller = new AbortController()
    readIndex(`gallery/index.json${revision ? '?refresh=1' : ''}`, controller.signal)
      .then((value) => {
        const gallery = value as GalleryData
        if (controller.signal.aborted) return
        if (!Array.isArray(gallery.albums) || !Array.isArray(gallery.photos)) throw new Error('相册数据格式不正确。')
        setData(gallery)
      }).catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)) })
    return () => controller.abort()
  }, [readIndex, revision])

  const target = browser.category
  const targetId = target?.id
  useEffect(() => {
    if (!tagging) return
    const controller = new AbortController()
    adminRequest<unknown>('/cms/tag_catalog?module=photos', undefined, controller.signal).then((value) => {
      if (!isTagCatalog(value)) throw new Error('照片标签分类格式不正确。')
      if (!controller.signal.aborted) setTagCatalog(value)
    }).catch((reason) => { if (!controller.signal.aborted) setTagError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, tagReload, tagging])

  const photoOrder = ordering.orders?.photos
  const allPhotos = useMemo(() => orderResources(data?.photos ?? [], photoOrder), [data, photoOrder])
  const photos = browser.selectedId
    ? orderResources(allPhotos.filter((photo) => browser.includesItem(photo.id)), target?.itemOrder)
    : allPhotos
  const query = useDeferredValue(search.trim().toLowerCase())
  const visible = query ? photos.filter((photo) => matchesSearch(photoSearchText(photo), query)) : photos
  const categoryItems = useMemo(() => allPhotos.map((photo) => ({
    id: photo.id, title: photoDisplayName(photo.name), cover: adminLibraryAsset(photo.thumb),
  })), [adminLibraryAsset, allPhotos])
  const photoOrderItems = useMemo(() => (data?.customPhotoOrder ? data.photos : data?.photos.toSorted(comparePhotoDates))?.map((photo) => ({
    id: photo.id, title: photoDisplayName(photo.name), cover: adminLibraryAsset(photo.thumb),
  })) ?? [], [adminLibraryAsset, data])
  const selectedPhoto = photos.find((photo) => photo.id === photoId)
  const tagCategories = (target?.group ? target.tagCategories : undefined) ?? data?.tagCategories ?? []
  const knownTags = selectedPhoto || tagging
    ? [...new Set([...(data?.photos.flatMap((photo) => photo.tags) ?? []),
      ...(tagCategories.flatMap((group) => group.tags) ?? [])])]
    : []
  const photoTagGroups = selectedPhoto
    ? groupTags(tagCategories, [...knownTags, ...tagCategories.flatMap((group) => group.tags)], true)
    : []

  function closePhoto(open: boolean) {
    if (open || photoSaving || photoDeleting || photoDirty && !window.confirm('图片修改尚未保存，确定放弃修改吗？')) return
    setPhotoId(null); setPhotoDirty(false)
  }

  const navigatePhoto = useCallback((id: string) => { setPhotoId(id); setPhotoDirty(false) }, [])
  const savedPhotoDetails = useCallback((id: string, details: GalleryPhotoDetails) => {
    setData((previous) => previous ? { ...previous, photos: previous.photos.map((photo) => photo.id === id ? { ...photo, ...details } : photo) } : previous)
  }, [])

  function canChangePhoto() {
    return !photoSaving && !photoDeleting && (!photoDirty || window.confirm('图片修改尚未保存，确定放弃修改并切换照片吗？'))
  }

  async function deleteCurrentPhoto() {
    if (!deleteTarget || busy) return
    const { id } = deleteTarget
    setPhotoDeleting(true); setDeleteError('')
    try {
      await adminRequest('/photos/delete', { id })
      const index = visible.findIndex((photo) => photo.id === id)
      const remaining = visible.filter((photo) => photo.id !== id)
      setData((previous) => previous ? { ...previous, photos: previous.photos.filter((photo) => photo.id !== id) } : previous)
      browser.retry()
      setPhotoId(remaining[Math.min(Math.max(0, index), remaining.length - 1)]?.id || null)
      setPhotoDirty(false); setDeleteTarget(null); setRevision((value) => value + 1)
    } catch (reason) { setDeleteError(errorMessage(reason)) }
    finally { setPhotoDeleting(false) }
  }

  function closeTags(open: boolean) {
    if (open || tagSaving || (tagDirty && !window.confirm('标签管理尚未保存，确定放弃修改吗？'))) return
    setTagging(false)
    setTagDirty(false)
  }

  function savedTags() {
    setTagDirty(false)
    setTagging(false)
    browser.retry()
    setRevision((current) => current + 1)
  }

  return <>
    {error ? <AdminNotice title="无法读取相册" error><p>{error}</p><Button type="button" variant="outline" size="sm" className="mt-3" disabled={busy} onClick={() => { setError(''); setData(null); setRevision((value) => value + 1) }}>重试</Button></AdminNotice> : null}
    <div className="admin-films-workspace">
      <section className="admin-film-library" aria-labelledby="admin-album-list-heading">
        <AdminLibraryHeading id="admin-album-list-heading" title="我的照片"
          count={browser.categories?.length ?? 0} autoTags={autoTags} disabled={busy} />
        <ResourceCategoryManager browser={browser} unit="张照片" items={categoryItems}
          disabled={busy || !data} onDirty={setCategoryDirty} onBrowse={() => setSearch('')}>
          <Button type="button" variant="outline" size="touch" aria-haspopup="dialog" disabled={busy || !data}
            onClick={() => { setTagCatalog(null); setTagError(''); setTagging(true) }}><TagsIcon data-icon="inline-start" />标签管理</Button>
        </ResourceCategoryManager>
      </section>
      <section className="admin-resource-panel" aria-label="照片管理">
        {data ? <>
          <div className="admin-album-heading">
            <h2 className="min-w-0 wrap-anywhere">{browser.title}</h2>
            <span>{visible.length} 张照片</span>
          </div>
          <AlbumPhotos key={browser.selectedId} categoryId={targetId}
            uncategorized={browser.isUncategorized} tagCategories={tagCategories}
            photos={visible} query={query} busy={busy} onBusy={setUploading}
            onUploaded={() => {
              ordering.reload()
              if (targetId) browser.retry()
              setRevision((current) => current + 1)
            }} onEdit={setPhotoId}
            toolbar={<>
              <AdminResourceSearch label={searchLabels.photos} value={search} onChange={setSearch} />
              {target ? <CategoryItemOrderButton browser={browser} items={categoryItems} disabled={busy} />
                : !browser.isUncategorized && <ResourceOrderButton ordering={ordering} categories={browser.categories} scope="photos" label="全部排序" items={photoOrderItems} disabled={busy} />}
            </>} />
        </> : !error ? <Skeleton className="aspect-3/2 rounded-xl" /> : null}
      </section>
    </div>
    <Dialog open={Boolean(selectedPhoto)} onOpenChange={closePhoto}>
      <DialogContent className="admin-resource-editor-dialog admin-photo-tags-dialog sm:max-w-none">
        <DialogHeader className="sr-only"><DialogTitle>编辑图片</DialogTitle><DialogDescription>{selectedPhoto ? photoDisplayName(selectedPhoto.name) : ''}</DialogDescription></DialogHeader>
        {selectedPhoto ? <PhotoTagsPager photos={visible} photo={selectedPhoto}
          tagGroups={photoTagGroups} categoryBrowser={browser} dirty={photoDirty} saving={photoSaving} onBeforeNavigate={canChangePhoto} onNavigate={navigatePhoto}
          onDelete={() => { setDeleteError(''); setDeleteTarget(selectedPhoto) }} onDirty={setPhotoDirty} onSaving={setPhotoSaving} onSaved={savedPhotoDetails} /> : null}
        <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open && !photoDeleting) setDeleteTarget(null) }}>
          <DialogContent showCloseButton={false}>
            <DialogHeader><DialogTitle>删除图片</DialogTitle>
              <DialogDescription>{online ? '合并删除草稿后，将删除这张图片及其原图、预览图和缩略图。'
                : `将删除「${deleteTarget ? photoDisplayName(deleteTarget.name) : ''}」及其原图、预览图和缩略图。删除后无法撤销。`}</DialogDescription></DialogHeader>
            {photoDirty ? <p className="admin-help">尚未保存的图片修改也会一起放弃。</p> : null}
            {deleteError ? <AdminNotice title="删除未完成" error>{deleteError}</AdminNotice> : null}
            <DialogFooter><Button type="button" variant="outline" size="touch" disabled={photoDeleting} onClick={() => setDeleteTarget(null)}>不删了</Button><Button type="button" variant="destructive" size="touch" disabled={busy} onClick={() => void deleteCurrentPhoto()}>{photoDeleting ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}{photoDeleting ? '正在删除' : '确认删除'}</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
    <Dialog open={tagging} onOpenChange={closeTags}>
      <DialogContent className="admin-tag-dialog sm:max-w-none" showCloseButton={!tagSaving}>
        <DialogHeader>
          <DialogTitle>标签管理</DialogTitle>
          <DialogDescription className="wrap-anywhere">管理所有照片的标签，分类调整会同步到所有相册类别。</DialogDescription>
        </DialogHeader>
        {tagging && (tagError ? <AdminNotice title="无法读取标签" error><p>{tagError}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => { setTagError(''); setTagReload((value) => value + 1) }}>重试</Button>
          </AdminNotice> : tagCatalog ? <TagCategoryManager module="photos" catalog={tagCatalog} tags={knownTags}
            onDirty={setTagDirty} onSaving={setTagSaving} onSaved={savedTags} />
          : <Skeleton className="h-40" aria-label="正在读取标签" aria-busy="true" />)}
      </DialogContent>
    </Dialog>
  </>
}
