/** 管理自建与外链视频、分 P 资料、封面和标签。 */

import { useDeferredValue, useEffect, useId, useRef, useState } from 'react'
import { LoaderCircleIcon, PlusIcon, RefreshCwIcon, SaveIcon, SearchIcon, TagsIcon, VideoIcon } from 'lucide-react'
import { SourceDescription } from '@/components/media-text'
import { VideoCover } from '@/components/video-cover'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { bilibiliCoverUrl, bilibiliEndpoint, bilibiliVideoId, douyinVideoUrl, youtubeVideoId, ytdlpEndpoint, type ExternalVideoPreview, type VideoSource } from '@/lib/audiovisual'
import { categoryVideoItems, videoCategoryItemId } from '@/lib/resource-categories'
import { orderResources, videoOrderRows } from '@/lib/resource-order'
import { searchLabels, videoSearchText } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, isTagCatalog, orderResourceTags, type TagCatalog, type TagCategory } from '@/lib/tag-categories'
import { AdminActionLabel, AdminIconButton, AdminNotice } from './admin-ui'
import { AdminError, errorMessage } from './api'
import { lookupBilibiliInBrowser } from './bilibili-lookup'
import { useCollectionBackend } from './collection-backend'
import { LocalMediaForm } from './local-media-form'
import { MediaTextEditor } from './markdown-editor'
import { AdminLibraryHeading, AdminResourceGrid, AdminResourceList, AdminResourceSearch, type AutoTagPreference } from './resource-browser'
import { CategoryMembershipField, ResourceEditTabs } from './resource-edit-layout'
import { useCategorySelection } from './use-category-selection'
import { CategoryItemOrderButton, ResourceCategoryManager } from './resource-category-manager'
import { ResourceEditorActions, ResourceEditorPager } from './resource-editor-pager'
import { ResourceOrderButton } from './resource-order'
import { useResourceOrders } from './use-resource-orders'
import { ResourceTagEditor } from './resource-tag-editor'
import { TagCategoryManager } from './tag-category-manager'
import { useResourceCategories } from './use-resource-categories'
import type { ResourceCategoryBrowser } from './use-resource-categories'

type SavedVideo = { id: string; title: string; cover: string; tags: string[]; customMarkdown?: string } & VideoSource
type BilibiliPreview = { bvid: string; duration?: number | null; description?: string; author?: string; warning?: string } & Pick<SavedVideo, 'title' | 'cover'>
type VideoPreview = BilibiliPreview | ExternalVideoPreview
type VideoCatalog = { revision: string; videos: SavedVideo[] }
type VideoRefreshResult = { catalog: VideoCatalog; coverFetched: boolean }
type DialogPage = 'add' | 'custom' | 'categories' | { id: string }
const bilibiliSourceName = 'bilibili'
const listEndpoint = `${bilibiliEndpoint}/videos`
const tagEndpoint = '/cms/tag_catalog?module=bilibili'

function videoSourceName(video: VideoSource) {
  if (video.media) return '自建'
  if (video.bvid) return bilibiliSourceName
  if (youtubeVideoId(video.url)) return 'YouTube'
  if (douyinVideoUrl(video.url)) return '抖音'
}

export function VideoManager({ onDirty, autoTags }: { onDirty: (dirty: boolean) => void; autoTags: AutoTagPreference }) {
  const { request: adminRequest, asset: adminLibraryAsset } = useCollectionBackend()
  const [catalog, setCatalog] = useState<VideoCatalog | null>(null)
  const [tagCatalog, setTagCatalog] = useState<TagCatalog | null>(null)
  const [reload, setReload] = useState(0)
  const [search, setSearch] = useState('')
  const [dialog, setDialog] = useState<DialogPage | null>(null)
  const [dirty, setDirty] = useState(false)
  const [folderDirty, setFolderDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [bulkAction, setBulkAction] = useState<'covers' | 'refresh' | null>(null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const browser = useResourceCategories('video', '视频')
  const ordering = useResourceOrders()
  const bulkRequest = useRef<AbortController | null>(null)
  const bulkBusy = bulkAction !== null
  const query = useDeferredValue(search.trim().toLowerCase())
  const videoRows = videoOrderRows(catalog?.videos ?? [])
  const videos = orderResources(videoRows, ordering.orders?.video).map(({ item }) => item)
  const categoryRows = Array.from(categoryVideoItems(videos), ([id, item]) => ({ id, item }))
  const categoryItems = categoryRows.map(({ id, item }) => ({
    id, title: item.title, tags: item.tags, detail: videoSourceName(item), cover: item.cover && adminLibraryAsset(item.cover),
  }))
  const categoryVideos = browser.selectedId
    ? orderResources(categoryRows.filter(({ id }) => browser.includesItem(id)), browser.category?.itemOrder).map(({ item }) => item)
    : videos
  const visible = categoryVideos.filter((item) => !query || matchesSearch(videoSearchText(item), query))
  const knownTags = [...new Set([...videos.flatMap((item) => item.tags), ...(tagCatalog?.categories.flatMap((group) => group.tags) ?? [])])]
  const tagGroups = groupTags(tagCatalog?.categories ?? [], knownTags)
  const missingCovers = [...new Set(videos.flatMap((item) => item.bvid && !item.cover ? [item.bvid] : []))]
  const refreshable = catalog?.videos.filter((item) => !item.media) ?? []
  const editingVideo = dialog && typeof dialog === 'object' ? videos.find((item) => item.id === dialog.id) : null

  useEffect(() => { onDirty(dirty || folderDirty || saving) }, [dirty, folderDirty, saving, onDirty])
  useEffect(() => () => { onDirty(false); bulkRequest.current?.abort() }, [onDirty])
  useEffect(() => {
    const controller = new AbortController()
    Promise.all([
      adminRequest<VideoCatalog>(listEndpoint, undefined, controller.signal),
      adminRequest<unknown>(tagEndpoint, undefined, controller.signal),
    ]).then(([items, tags]) => {
      if (controller.signal.aborted) return
      if (!Array.isArray(items.videos) || typeof items.revision !== 'string' || !isTagCatalog(tags)) throw new Error('视频或标签目录格式不正确。')
      setCatalog(items); setTagCatalog(tags)
    }).catch((reason) => { if (!controller.signal.aborted) setLoadError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, reload])

  function finishDialog(notice = '') {
    setDialog(null); setDirty(false); setMessage(notice)
  }

  function reloadCatalog(notice = '') {
    finishDialog(notice)
    setCatalog(null); setLoadError(''); setError('')
    setReload((value) => value + 1)
  }

  async function savedVideo(id: string, { custom = false } = {}) {
    setSearch(''); setError(''); setMessage('')
    ordering.reload()
    const notice = custom ? '视频资料已保存。' : '视频已收录。'
    try {
      await browser.addItem(id)
      if (custom) finishDialog(notice)
      else setMessage(notice)
    } catch (reason) {
      if (custom) finishDialog()
      setError(`${notice}加入类别失败，${errorMessage(reason)}`)
    }
    setLoadError('')
    setReload((value) => value + 1)
  }

  function openCreation(mode: 'add' | 'custom') {
    setMessage(''); setError(''); setDialog(mode)
  }

  function completeEdit(value: VideoCatalog, notice: string) {
    if (value.videos.length !== catalog?.videos.length) browser.retry()
    finishDialog(notice)
    setCatalog(value)
  }

  function closeDialog(open: boolean) {
    if (open || saving || (dirty && !window.confirm('修改尚未保存，确定放弃吗？'))) return
    finishDialog()
  }

  async function fillCovers() {
    if (bulkRequest.current || !missingCovers.length) return
    const controller = new AbortController()
    bulkRequest.current = controller
    setBulkAction('covers'); setError('')
    let updated = 0
    let failed = 0
    try {
      for (let start = 0; start < missingCovers.length; start += 6) {
        setMessage(`正在搜取封面 ${start + 1} / ${missingCovers.length}`)
        const result = await adminRequest<{ updated: number; failed: number; catalog: VideoCatalog }>(`${bilibiliEndpoint}/covers`,
          { bvids: missingCovers.slice(start, start + 6) }, controller.signal)
        if (controller.signal.aborted) return
        updated += result.updated; failed += result.failed
        setCatalog(result.catalog)
      }
      setMessage(`已补齐 ${updated} 条视频的封面。${failed ? `还有 ${failed} 个 BV 号未获取到封面。` : ''}`)
    } catch (reason) {
      if (!controller.signal.aborted) { setError(errorMessage(reason)); setMessage(updated ? `已补齐 ${updated} 条视频的封面。` : '') }
    } finally {
      if (!controller.signal.aborted) setBulkAction(null)
      bulkRequest.current = null
    }
  }

  async function refreshResources() {
    if (bulkRequest.current || !catalog || !refreshable.length) return
    const controller = new AbortController()
    bulkRequest.current = controller
    setBulkAction('refresh'); setError('')
    const targets = refreshable
    let revision = catalog.revision
    let updated = 0
    let withoutNewCover = 0
    let failed = 0
    let firstFailure = ''
    const summary = () => `已更新 ${updated} 条视频。${withoutNewCover ? `其中 ${withoutNewCover} 条未获取到新封面。` : ''}${failed ? `${failed} 条更新失败。` : ''}`

    try {
      for (const video of targets) {
        setMessage(`正在更新资源 ${updated + failed + 1} / ${targets.length}`)
        try {
          const result = await adminRequest<VideoRefreshResult>(`${listEndpoint}/refresh`, { id: video.id, revision }, controller.signal)
          if (controller.signal.aborted) return
          revision = result.catalog.revision
          updated++
          if (!result.coverFetched) withoutNewCover++
          setCatalog(result.catalog)
        } catch (reason) {
          if (controller.signal.aborted) return
          if (!(reason instanceof AdminError) || [0, 401, 403, 409].includes(reason.status)) throw reason
          failed++
          firstFailure ||= errorMessage(reason)
        }
      }
      setMessage(summary())
      if (!updated && firstFailure) setError(firstFailure)
    } catch (reason) {
      if (controller.signal.aborted) return
      if (reason instanceof AdminError && reason.status === 409) {
        reloadCatalog(`视频列表已变化，更新已停止。${summary()}`)
      } else {
        setError(errorMessage(reason))
        setMessage(`更新已停止。${summary()}`)
      }
    } finally {
      if (!controller.signal.aborted) setBulkAction(null)
      bulkRequest.current = null
    }
  }

  return <>
    {loadError ? <AdminNotice title="无法读取视频" error><p>{loadError}</p><Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => reloadCatalog()}>重新读取</Button></AdminNotice> : null}
    <div className="admin-films-workspace">
      <section className="admin-film-library" aria-labelledby="admin-bili-list">
        <AdminLibraryHeading id="admin-bili-list" title="我的视频" count={browser.categories?.length ?? 0}
          autoTags={autoTags} disabled={!catalog || bulkBusy || saving} />
        <ResourceCategoryManager browser={browser} unit="个视频" items={categoryItems} total={videos.length}
          disabled={!catalog || bulkBusy || saving} onDirty={setFolderDirty} onBrowse={() => setSearch('')}>
          <Button type="button" variant="outline" size="touch" disabled={!catalog || !tagCatalog || bulkBusy} onClick={() => setDialog('categories')}>
            <TagsIcon data-icon="inline-start" />标签管理
          </Button>
        </ResourceCategoryManager>
      </section>
      <section className="admin-resource-panel" aria-label="视频管理">
        {catalog ? <>
          <div className="admin-album-heading"><h2>{browser.title}</h2><span>{visible.length} 个视频</span></div>
          <div className="flex flex-wrap items-center gap-3">
            <AdminResourceSearch label={searchLabels.video} value={search} onChange={setSearch} />
            {browser.category ? <CategoryItemOrderButton browser={browser} items={categoryItems} disabled={bulkBusy || saving} />
              : !browser.isUncategorized && <ResourceOrderButton ordering={ordering} categories={browser.categories} scope="video" label="全部排序"
                items={videoRows.map(({ id, item }) => ({ id, categoryItemId: videoCategoryItemId(item), title: item.title, cover: item.cover && adminLibraryAsset(item.cover) }))} disabled={bulkBusy || saving} />}
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
              {missingCovers.length ? <Button type="button" variant="outline" size="touch" disabled={bulkBusy} onClick={() => void fillCovers()}>
                {bulkAction === 'covers' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}补齐封面
              </Button> : null}
              <div className="admin-resource-actions flex flex-wrap items-center gap-2">
                <AdminIconButton variant="outline" label="更新资源" disabled={bulkBusy || !refreshable.length} onClick={() => void refreshResources()}>
                  {bulkAction === 'refresh' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <RefreshCwIcon data-icon="inline-start" />}
                </AdminIconButton>
                {!browser.isUncategorized ? <>
                  <Button type="button" variant="outline" size="touch" disabled={bulkBusy} onClick={() => openCreation('custom')}>
                    <PlusIcon data-icon="inline-start" /><AdminActionLabel short="自建">自建视频</AdminActionLabel>
                  </Button>
                  <Button type="button" variant="outline" size="touch" disabled={bulkBusy} onClick={() => openCreation('add')}>
                    <PlusIcon data-icon="inline-start" /><AdminActionLabel short="收录">收录视频</AdminActionLabel>
                  </Button>
                </> : null}
              </div>
            </div>
          </div>
          {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
          {message ? <p className="admin-help" role="status">{message}</p> : null}
          <AdminResourceList key={JSON.stringify([browser.selectedId, query])} label="视频列表">
            <AdminResourceGrid layout="video" items={visible} uncategorized={browser.isUncategorized} title={(item) => item.title} tagCategories={tagGroups}
              detail={videoSourceName}
              cover={(item) => <VideoCover cover={item.cover} className="size-full rounded-none" />} onEdit={(item) => setDialog({ id: item.id })}
              disabled={bulkBusy} icon={VideoIcon} unit="个"
              empty={query ? '没有匹配的视频' : browser.isUncategorized ? '没有未分类视频' : browser.category ? '这个类别还没有视频' : '还没有收录视频'} />
          </AdminResourceList>
        </> : !loadError ? <Skeleton className="aspect-3/2 rounded-xl" /> : null}
      </section>
    </div>
    <Dialog open={Boolean(dialog)} onOpenChange={closeDialog}>
      <DialogContent className={dialog === 'categories' ? 'admin-tag-dialog sm:max-w-none'
        : editingVideo ? 'admin-resource-editor-dialog sm:max-w-lg' : 'max-h-[90dvh] overflow-y-auto sm:max-w-lg'}
        initialFocus={dialog === 'add' || dialog === 'custom' ? undefined : false} showCloseButton={!saving}>
        {typeof dialog === 'string' ? <DialogHeader>
          <DialogTitle>{dialog === 'categories' ? '标签管理' : dialog === 'custom' ? '自建视频' : '收录视频'}</DialogTitle>
        </DialogHeader> : null}
        {dialog === 'categories' && tagCatalog ? <TagCategoryManager module="bilibili" catalog={tagCatalog} tags={knownTags} onDirty={setDirty}
          onSaving={setSaving} onSaved={() => { browser.retry(); reloadCatalog('标签管理已保存。') }} /> : null}
        {dialog === 'add' ? <>
          {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
          {message ? <p className="admin-help" role="status">{message}</p> : null}
          <VideoAdd hasSource={(source) => videos.some((item) => item.bvid === source || item.url === source)}
            onSaving={setSaving} onSaved={(id) => savedVideo(id)} />
        </> : null}
        {dialog === 'custom' ? <LocalMediaForm kind="video" onCancel={() => closeDialog(false)} onDirty={setDirty}
          onSaving={setSaving} onSaved={(id) => savedVideo(id, { custom: true })} /> : null}
        {editingVideo && catalog ? <ResourceEditorPager items={visible} itemId={editingVideo.id} label="视频" unit="个" disabled={saving}
          onBeforeNavigate={() => !dirty || window.confirm('视频修改尚未保存，确定放弃修改并切换视频吗？')}
          onNavigate={(id) => { setDirty(false); setDialog({ id }) }}>
          <VideoTagEditor video={editingVideo} revision={catalog.revision} groups={tagGroups} categoryBrowser={browser}
            onDirty={setDirty} onSaving={setSaving} onReload={() => reloadCatalog()} onRefreshed={setCatalog} onCompleted={completeEdit} />
        </ResourceEditorPager> : null}
      </DialogContent>
    </Dialog>
  </>
}

function VideoAdd({ hasSource, onSaving, onSaved }: {
  hasSource: (source: string) => boolean; onSaving: (pending: boolean) => void
  onSaved: (id: string, added: boolean) => Promise<void>
}) {
  const { request, online } = useCollectionBackend()
  const [query, setQuery] = useState('')
  const [preview, setPreview] = useState<VideoPreview | null>(null)
  const [pending, setPending] = useState<'search' | 'save' | null>(null)
  const [error, setError] = useState('')
  const saved = preview && hasSource('bvid' in preview ? preview.bvid : preview.url)
  const manual = preview && 'warning' in preview && preview.warning ? preview : null

  async function search() {
    const bvid = bilibiliVideoId(query.trim())
    setError(''); setPreview(null)
    setPending('search'); onSaving(true)
    try {
      if (bvid) {
        const video = await request<Omit<BilibiliPreview, 'bvid'>>(`${bilibiliEndpoint}/details?${new URLSearchParams({ bvid })}`)
        setPreview({ ...video, bvid })
      } else {
        setPreview(await request<ExternalVideoPreview>(`${ytdlpEndpoint}/lookup`, { url: query.trim() }))
      }
    } catch (reason) {
      if (online && bvid && reason instanceof AdminError && reason.status === 502) {
        try {
          setPreview({ ...await lookupBilibiliInBrowser(bvid), bvid })
        } catch {
          setPreview({ bvid, title: '', cover: '', warning: '哔哩哔哩暂时未返回资料，可填写标题后收录' })
        }
      } else setError(errorMessage(reason))
    }
    finally { setPending(null); onSaving(false) }
  }

  async function save() {
    if (!preview?.title.trim() || saved || pending) return
    if ('bvid' in preview && preview.warning && preview.cover.trim() && !bilibiliCoverUrl(preview.cover.trim())) {
      setError('请填写有效的哔哩哔哩封面链接。')
      return
    }
    setError(''); setPending('save'); onSaving(true)
    try {
      const { saved: added } = 'bvid' in preview
        ? await request<{ saved: boolean }>(`${bilibiliEndpoint}/save`, online ? {
          ...preview, cover: preview.cover.trim(),
        } : { bvid: preview.bvid })
        : await request<{ saved: boolean }>(`${ytdlpEndpoint}/save`, { url: preview.url, title: preview.title, cover: preview.cover,
          duration: preview.duration, description: preview.description, author: preview.author })
      await onSaved('bvid' in preview ? preview.bvid : preview.url, added)
      setQuery(''); setPreview(null)
    }
    catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(null); onSaving(false) }
  }

  return <>
    <form onSubmit={(event) => { event.preventDefault(); if (!pending) void search() }}>
      <Field><FieldLabel htmlFor="video-query">{bilibiliSourceName}、抖音或 YouTube 链接</FieldLabel><div className="flex flex-wrap gap-2">
        <InputGroup className="h-11 min-w-40 flex-1"><InputGroupInput id="video-query" placeholder="粘贴链接、抖音分享内容或 BV 号" value={query} onChange={(event) => { setQuery(event.target.value); setPreview(null); setError('') }} disabled={Boolean(pending)} maxLength={1600} required /><InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon></InputGroup>
        <AdminIconButton type="submit" label={pending === 'search' ? '正在查询' : '查询'} disabled={!query.trim() || Boolean(pending)}>
          {pending === 'search' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SearchIcon data-icon="inline-start" />}
        </AdminIconButton>
      </div></Field>
    </form>
    {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    {preview ? <>
      {manual && !saved ? <>
        <p className="admin-help" role="status">{manual.warning}。</p>
        <Field>
          <FieldLabel htmlFor="video-title">视频标题</FieldLabel>
          <Input id="video-title" value={manual.title} maxLength={500} disabled={Boolean(pending)} onChange={(event) => setPreview({ ...manual, title: event.target.value })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="video-cover">封面图片链接（选填）</FieldLabel>
          <Input id="video-cover" type="url" value={manual.cover} maxLength={2048} disabled={Boolean(pending)} onChange={(event) => setPreview({ ...manual, cover: event.target.value })} />
        </Field>
      </> : !saved ? <div className="flex flex-wrap items-center gap-3"><VideoCover cover={preview.cover} className="w-40" /><p className="min-w-0 flex-1 break-words">{preview.title}</p></div> : null}
      <SourceDescription text={preview.description} className="max-h-40 overflow-y-auto" />
      <DialogFooter><Button type="button" size="touch" disabled={Boolean(pending || saved || !preview.title.trim())} onClick={() => void save()}>
        <SaveIcon data-icon="inline-start" />{saved ? '已收录' : pending === 'save' ? '正在收录' : <AdminActionLabel short="收录">收录视频</AdminActionLabel>}
      </Button></DialogFooter>
    </> : null}
  </>
}

function VideoTagEditor({ video, revision, groups, categoryBrowser, onDirty, onSaving, onRefreshed, onCompleted, onReload }: {
  video: SavedVideo; revision: string; groups: TagCategory[]; categoryBrowser: ResourceCategoryBrowser
  onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void
  onRefreshed: (value: VideoCatalog) => void; onCompleted: (value: VideoCatalog, notice: string) => void; onReload: () => void
}) {
  const { request: adminRequest, online } = useCollectionBackend()
  const formId = useId()
  const categoryItemId = videoCategoryItemId(video)
  const categorySelection = useCategorySelection(categoryItemId, categoryBrowser)
  const [tags, setTags] = useState(video.tags)
  const originalMarkdown = video.customMarkdown ?? ''
  const [markdown, setMarkdown] = useState(originalMarkdown)
  const [input, setInput] = useState('')
  const [pending, setPending] = useState<'save' | 'delete' | 'refresh' | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [conflict, setConflict] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const disabled = pending !== null || conflict
  const dirty = markdown !== originalMarkdown || JSON.stringify(tags) !== JSON.stringify(video.tags) || Boolean(input.trim()) || categorySelection.dirty

  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])

  function nextTags(added: string[]) {
    const next = orderResourceTags([...new Set([...tags, ...added])], groups)
    if (next.length > 100 || next.some((tag) => tag.length > 64)) throw new Error('最多添加 100 个标签，每个标签不超过 64 字。')
    return next
  }

  function inputTags() {
    return input.split(/[,，、;；\n]+/).map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean)
  }

  function add(added = inputTags()) {
    if (!added.length) return
    try { setTags(nextTags(added)); setInput(''); setError('') }
    catch (reason) { setError(errorMessage(reason)) }
  }

  async function apply(action: 'save' | 'delete' | 'refresh') {
    if (disabled || (action === 'save' && !dirty)) return
    setError(''); setMessage(''); setPending(action); onSaving(true)
    const target = { id: video.id, revision }
    try {
      if (action === 'refresh') {
        const result = await adminRequest<VideoRefreshResult>(`${listEndpoint}/refresh`, target)
        const refreshed = result.catalog.videos.find((item) => item.id === video.id)
        if (refreshed && markdown === originalMarkdown) setMarkdown(refreshed.customMarkdown ?? '')
        onRefreshed(result.catalog)
        setMessage(result.coverFetched ? '视频资料已更新。' : '已更新可读取的资料，暂未获取到新封面。')
      } else if (action === 'delete') {
        onCompleted(await adminRequest<VideoCatalog>(`${listEndpoint}/delete`, target), online ? '删除草稿已保存。' : '视频已删除。')
      } else {
        if (categorySelection.dirty) await categorySelection.save()
        const updated = await adminRequest<VideoCatalog>(listEndpoint, { ...target, tags: nextTags(inputTags()),
          ...(markdown !== originalMarkdown ? { customMarkdown: markdown } : {}) })
        onCompleted(updated, '视频资料已保存。')
      }
    } catch (reason) {
      setError(errorMessage(reason)); setConflict(reason instanceof AdminError && reason.status === 409)
    } finally {
      setPending(null); onSaving(false)
    }
  }

  return <form id={formId} className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void apply('save') }}>
    <DialogHeader>
      <DialogTitle className="pr-8">编辑视频</DialogTitle>
      <div className="flex items-center justify-between gap-2">
        <DialogDescription className="min-w-0 break-words">{video.title}</DialogDescription>
        {!video.media ? <AdminIconButton variant="ghost" className="px-2.5" label={pending === 'refresh' ? '正在获取' : '重新获取'}
          disabled={disabled} onClick={() => void apply('refresh')}>
          {pending === 'refresh' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <RefreshCwIcon data-icon="inline-start" />}
        </AdminIconButton> : null}
      </div>
    </DialogHeader>
    <VideoCover cover={video.cover} className="w-full max-w-44" />
    <ResourceEditTabs
      tags={<ResourceTagEditor title="这条视频的标签" orderLabel="视频标签" tags={tags} input={input} groups={groups} disabled={disabled}
        onChange={setTags} onInputChange={setInput} onAddInput={add} onAddTag={(tag) => add([tag])} />}
      categories={<CategoryMembershipField browser={categoryBrowser} targetId={categoryItemId} selected={categorySelection.selection}
        onToggle={categorySelection.toggle} disabled={disabled} />}
      text={<MediaTextEditor value={markdown} disabled={disabled} onChange={setMarkdown} onSave={() => void apply('save')} />}
    />
    {message ? <p className="admin-help" role="status">{message}</p> : null}
    {error && !confirmDelete ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    <ResourceEditorActions>
      {conflict ? <Button type="button" variant="outline" size="touch" onClick={onReload}>重新读取</Button> : null}
      <Button type="submit" form={formId} size="touch" className="px-3 sm:px-5" disabled={!dirty || disabled}>
        {pending === 'save' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
        {pending === 'save' ? '正在保存' : '保存资料'}
      </Button>
      <Button type="button" variant="destructive-link" size="sm" disabled={disabled}
        onClick={() => { setError(''); setConfirmDelete(true) }}>删除视频</Button>
    </ResourceEditorActions>
    <Dialog open={confirmDelete} onOpenChange={(open) => { if (!open && pending !== 'delete') setConfirmDelete(false) }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>删除视频</DialogTitle>
          <DialogDescription>从收藏中删除「{video.title}」？</DialogDescription>
        </DialogHeader>
        {error ? <AdminNotice title="删除未完成" error>{error}</AdminNotice> : null}
        <DialogFooter>
          {conflict ? <Button type="button" variant="outline" size="touch" onClick={onReload}>重新读取</Button> : null}
          <Button type="button" variant="outline" size="touch" disabled={pending === 'delete'} onClick={() => setConfirmDelete(false)}>不删了</Button>
          {!conflict ? <Button type="button" variant="destructive" size="touch" disabled={disabled} onClick={() => void apply('delete')}>
            {pending === 'delete' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}
            {pending === 'delete' ? '正在删除' : '确认删除'}
          </Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </form>
}
