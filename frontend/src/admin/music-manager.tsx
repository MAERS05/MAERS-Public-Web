/** 浏览、收录和编辑音乐条目，协调类别、标签和播放来源信息。 */

import { useDeferredValue, useEffect, useState } from 'react'
import { Music2Icon, PlusIcon, TagsIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { musicDLEndpoint, musicDLSourceName, type MusicDLTrack, type MusicDLTrackLibrary } from '@/lib/audiovisual'
import { orderResources } from '@/lib/resource-order'
import { musicSearchText, searchLabels } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, isTagCatalog, transformCustomTags, type TagCatalog } from '@/lib/tag-categories'
import { AdminActionLabel, AdminImage, AdminNotice } from './admin-ui'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { LocalMediaForm } from './local-media-form'
import { MusicTrackTags } from './music-track-tags'
import { AdminLibraryHeading, AdminResourceGrid, AdminResourceList, AdminResourceSearch, type AutoTagPreference } from './resource-browser'
import { CategoryItemOrderButton, ResourceCategoryManager } from './resource-category-manager'
import { ResourceEditorPager } from './resource-editor-pager'
import { ResourceOrderButton } from './resource-order'
import { useResourceOrders } from './use-resource-orders'
import { MusicSourceLookup } from './music-source-lookup'
import { TagCategoryManager } from './tag-category-manager'
import { useResourceCategories } from './use-resource-categories'

type AudioChange = { item: MusicDLTrack } | { id: string; remove: true }

export function MusicManager({ onDirty, autoTags }: { onDirty: (dirty: boolean) => void; autoTags: AutoTagPreference }) {
  const { request: adminRequest, asset: adminLibraryAsset, online } = useCollectionBackend()
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [creationDirty, setCreationDirty] = useState(false)
  const [trackSearch, setTrackSearch] = useState('')
  const [tracks, setTracks] = useState<MusicDLTrack[] | null>(null)
  const [readError, setReadError] = useState('')
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [tagCatalog, setTagCatalog] = useState<TagCatalog | null>(null)
  const [tagError, setTagError] = useState('')
  const [tagReload, setTagReload] = useState(0)
  const [tagEditor, setTagEditor] = useState<'catalog' | MusicDLTrack | null>(null)
  const [tagDirty, setTagDirty] = useState(false)
  const [tagSaving, setTagSaving] = useState(false)
  const [folderDirty, setFolderDirty] = useState(false)
  const browser = useResourceCategories('music', '音乐')
  const ordering = useResourceOrders()
  const savedItems = tracks && orderResources(tracks, ordering.orders?.music)
  const categoryItems = (savedItems ?? []).map(({ id, title, artist, cover }) => ({ id, title, detail: artist, cover: cover && adminLibraryAsset(cover) }))
  const trackQuery = useDeferredValue(trackSearch.trim().toLowerCase())
  const matches = (savedItems ?? []).filter((track) => browser.includesItem(track.id)
    && (!trackQuery || matchesSearch(musicSearchText(track), trackQuery)))
  const visible = orderResources(matches, browser.category?.itemOrder)
  const knownTags = [...new Set((tracks ?? []).flatMap((track) => track.tags ?? []))]
  const categories = tagCatalog?.categories ?? []
  const tagGroups = groupTags(categories, [...knownTags, ...categories.flatMap((group) => group.tags)])
  useEffect(() => { onDirty(folderDirty || tagDirty || creationDirty || tagSaving || pending) },
    [folderDirty, tagDirty, creationDirty, tagSaving, pending, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    adminRequest<MusicDLTrackLibrary>(`${musicDLEndpoint}/tracks`, undefined, signal)
      .then((value) => { if (!signal.aborted) setTracks(value.tracks) },
        (reason) => { if (!signal.aborted) setReadError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, reload])

  useEffect(() => {
    const controller = new AbortController()
    adminRequest<unknown>('/cms/tag_catalog?module=musicdl', undefined, controller.signal).then((value) => {
      if (controller.signal.aborted) return
      if (!isTagCatalog(value)) throw new Error('音乐标签分类格式不正确')
      setTagCatalog(value)
    }).catch((reason) => { if (!controller.signal.aborted) setTagError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, tagReload])


  function changeOpen(next: boolean) {
    if (pending) return
    setOpen(next)
    setError(''); setMessage('')
  }

  function closeTags() {
    if (pending || tagSaving || (tagDirty && !window.confirm('修改尚未保存，确定放弃吗？'))) return
    setTagEditor(null)
    setError('')
  }

  function navigateTrack(id: string) {
    const track = visible.find((item) => item.id === id)
    if (!track) return
    setTagDirty(false); setTagEditor(track); setError('')
  }

  function closeCreation() {
    if (pending || (creationDirty && !window.confirm('修改尚未保存，确定放弃吗？'))) return
    setCreating(false)
    setCreationDirty(false)
  }

  async function createdTrack(id: string) {
    setTrackSearch(''); setReadError(''); setReload((value) => value + 1)
    ordering.reload()
    try {
      await browser.addItem(id)
      setMessage('音乐资料已保存。')
    } catch (reason) { setError(`音乐资料已保存。加入类别失败，${errorMessage(reason)}`) }
    setCreating(false); setCreationDirty(false)
  }

  async function updateCollection(body: AudioChange) {
    if (pending || !tracks) return
    setPending(true); setError(''); setMessage('')
    try {
      const { tracks: savedTracks } = await adminRequest<MusicDLTrackLibrary>(`${musicDLEndpoint}/tracks`, body)
      setTracks(savedTracks)
      if ('remove' in body) {
        setTagEditor(null); setTagDirty(false); browser.retry(); setMessage(online ? '删除草稿已保存。' : '已删除单曲。')
      } else {
        setTrackSearch('')
        ordering.reload()
        try {
          await browser.addItem(body.item.id)
          setMessage('单曲已收录。')
        } catch (reason) { setError(`单曲已收录。加入类别失败，${errorMessage(reason)}`) }
      }
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(false) }
  }


  return <div className="admin-films-workspace">
    <section className="admin-film-library" aria-labelledby="music-library-heading">
      <AdminLibraryHeading id="music-library-heading" title="我的音乐" count={browser.categories?.length ?? 0}
        autoTags={autoTags} disabled={pending} />
      <ResourceCategoryManager browser={browser} unit="首单曲"
        items={categoryItems}
        disabled={pending || !tracks} onDirty={setFolderDirty} onBrowse={() => setTrackSearch('')}>
        <Button type="button" variant="outline" size="touch" disabled={pending || !tracks} onClick={() => setTagEditor('catalog')}>
          <TagsIcon data-icon="inline-start" />标签管理
        </Button>
      </ResourceCategoryManager>
    </section>
    <section className="admin-resource-panel" aria-labelledby="musicdl-saved-heading">
      <div className="admin-album-heading"><h2 id="musicdl-saved-heading">{browser.title}</h2><span>{visible.length} 首单曲</span></div>
      <div className="flex flex-wrap items-center gap-3">
        <AdminResourceSearch label={searchLabels.music} value={trackSearch} onChange={setTrackSearch} />
        {browser.category ? <CategoryItemOrderButton browser={browser} items={categoryItems} disabled={pending || !tracks} />
          : !browser.isUncategorized && <ResourceOrderButton ordering={ordering} categories={browser.categories} scope="music" label="全部排序"
            items={(tracks ?? []).map(({ id, title, cover }) => ({ id, title, cover: cover && adminLibraryAsset(cover) }))} disabled={pending || !tracks} />}
        {!browser.isUncategorized ? <div className="admin-resource-actions ml-auto flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" size="touch" disabled={pending || !tracks}
            onClick={() => { setMessage(''); setError(''); setCreating(true) }}><PlusIcon data-icon="inline-start" /><AdminActionLabel short="自建">自建歌曲</AdminActionLabel></Button>
          <Dialog open={open} onOpenChange={changeOpen}>
            <DialogTrigger render={<Button type="button" variant="outline" size="touch" disabled={pending} />}>
              <PlusIcon data-icon="inline-start" /><AdminActionLabel short="收录">收录歌曲</AdminActionLabel>
            </DialogTrigger>
            <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" showCloseButton={!pending}>
              <DialogHeader><DialogTitle>收录歌曲</DialogTitle></DialogHeader>
              {open ? <MusicSourceLookup savedIds={savedItems ? new Set(savedItems.map(({ id }) => id)) : null}
                pending={pending} error={error} message={message} onSearch={() => { setError(''); setMessage('') }}
                onCollect={(item) => void updateCollection({ item })} /> : null}
            </DialogContent>
          </Dialog>
        </div> : null}
      </div>
      {!open && !tagEditor && error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
      {!open && message ? <AdminNotice title={message} /> : null}
      {readError ? <AdminNotice title="无法读取单曲" error>
        <p>{readError}</p>
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => { setReadError(''); setReload((current) => current + 1) }}>重新读取</Button>
      </AdminNotice> : !savedItems ? <div className="flex flex-col gap-2" role="status">
        <span className="sr-only">正在读取单曲…</span>
        {Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-16 rounded-xl" />)}
      </div> : <AdminResourceList key={JSON.stringify([browser.selectedId, trackQuery])} label="音乐列表">
        <AdminResourceGrid layout="music" items={visible} uncategorized={browser.isUncategorized} title={(item) => item.title} tagCategories={tagGroups}
          detail={(item) => [[item.artist, item.album].filter(Boolean).join(' · '), musicDLSourceName(item.id)]}
          cover={(item) => <AdminImage key={item.cover} src={item.cover ? adminLibraryAsset(item.cover) : null} alt="" fallbackIcon={Music2Icon} />}
          onEdit={(item) => { setError(''); setMessage(''); setTagEditor(item) }} disabled={pending} icon={Music2Icon} unit="首"
          empty={trackQuery ? '没有匹配的单曲' : browser.isUncategorized ? '没有未分类音乐' : browser.category ? '这个类别还没有单曲' : '还没有收录单曲'} />
      </AdminResourceList>}
    </section>
    <Dialog open={creating} onOpenChange={(open) => { if (!open) closeCreation() }}>
      {creating ? <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!pending}>
        <DialogHeader><DialogTitle>自建歌曲</DialogTitle></DialogHeader>
        <LocalMediaForm kind="audio" onCancel={closeCreation} onDirty={setCreationDirty} onSaving={setPending} onSaved={createdTrack} />
      </DialogContent> : null}
    </Dialog>
    <Dialog open={tagEditor !== null} onOpenChange={(open) => { if (!open) closeTags() }}>
      {tagEditor === 'catalog' ? <DialogContent className="admin-tag-dialog sm:max-w-none" showCloseButton={!tagSaving}>
        <DialogHeader><DialogTitle>标签管理</DialogTitle></DialogHeader>
        {tagError ? <AdminNotice title="无法读取标签管理" error>
          <p>{tagError}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => { setTagError(''); setTagReload((value) => value + 1) }}>重新读取</Button>
        </AdminNotice> : tagCatalog ? <TagCategoryManager module="musicdl" catalog={tagCatalog} tags={knownTags}
          onDirty={setTagDirty} onSaving={setTagSaving} onSaved={(value, changes) => {
            setTagCatalog(value); browser.retry()
            setTracks((current) => current?.map((track) => track.tags ? { ...track, tags: transformCustomTags(track.tags, changes) } : track) ?? null)
            setTagDirty(false); setTagEditor(null); setMessage('音乐标签管理已保存。')
          }} /> : <Skeleton className="h-40" aria-busy="true" aria-label="正在读取标签" />}
      </DialogContent> : tagEditor ? <DialogContent className="admin-resource-editor-dialog admin-audio-editor-dialog sm:max-w-md" showCloseButton={!tagSaving && !pending}>
        <ResourceEditorPager items={visible} itemId={tagEditor.id} label="单曲" unit="首" disabled={tagSaving || pending}
          onBeforeNavigate={() => !tagDirty || window.confirm('单曲修改尚未保存，确定放弃修改并切换单曲吗？')} onNavigate={navigateTrack}>
          <DialogHeader className="pr-7">
            <DialogTitle>编辑单曲</DialogTitle>
            <DialogDescription className="wrap-anywhere">{[tagEditor.title, tagEditor.artist.trim()].filter(Boolean).join(' · ')}</DialogDescription>
          </DialogHeader>
          {tagEditor.cover ? <div className="aspect-square w-full max-w-28 overflow-hidden rounded-md [&>img]:size-full [&>img]:object-cover">
            <AdminImage key={tagEditor.id} src={adminLibraryAsset(tagEditor.cover)} alt="专辑封面" fallbackIcon={Music2Icon} />
          </div> : null}
          {error ? <AdminNotice title="未能删除单曲" error>{error}</AdminNotice> : null}
          <MusicTrackTags track={tagEditor} groups={tagGroups} categoryBrowser={browser} saving={tagSaving || pending} onSaving={setTagSaving} onDirty={setTagDirty}
            onSaved={(value) => { setTracks(value); setTagEditor(null); setMessage('单曲资料已保存。') }}
            onRemove={() => {
              const warning = tagDirty ? '尚未保存的修改也会一起放弃。' : ''
              if (window.confirm(`从音乐收藏中删除「${tagEditor.title}」？${warning}`)) void updateCollection({ id: tagEditor.id, remove: true })
            }}
            onReload={() => { setTagEditor(null); setTagDirty(false); setReload((value) => value + 1) }} />
        </ResourceEditorPager>
      </DialogContent> : null}
    </Dialog>
  </div>
}
