/** 管理电台单集、频道信息、类别和自建音频。 */

import { useEffect, useState } from 'react'
import { PlusIcon, TagsIcon } from 'lucide-react'
import { RadioIcon } from '@/components/radio-icon'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { radioEpisodeTitle, radioSources, type RadioEpisodeSelection, type RadioLibrary, type RadioShow, type RadioSourceShow } from '@/lib/radio'
import { orderResources } from '@/lib/resource-order'
import { radioSearchText, searchLabels } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, isTagCatalog, orderResourceTags, transformCustomTags, type TagCatalog } from '@/lib/tag-categories'
import { AdminActionLabel, AdminImage, AdminNotice } from './admin-ui'
import { errorMessage } from './api'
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
import { RadioSourceLookup } from './radio-source-lookup'
import { TagCategoryManager } from './tag-category-manager'
import { useResourceCategories } from './use-resource-categories'

const endpoint = '/catalog/radio'
type Pending = 'create' | 'collect' | 'save' | 'remove'
const radioByline = (show: RadioShow) => [show.author, show.title].filter(Boolean).join(' · ')

export function RadioManager({ onDirty, autoTags }: { onDirty: (dirty: boolean) => void; autoTags: AutoTagPreference }) {
  const { request: adminRequest, asset: adminLibraryAsset } = useCollectionBackend()
  const browser = useResourceCategories('radio', '电台')
  const ordering = useResourceOrders()
  const [shows, setShows] = useState<RadioShow[]>([])
  const [showsLoaded, setShowsLoaded] = useState(false)
  const [readError, setReadError] = useState('')
  const [revision, setRevision] = useState(0)
  const [searchText, setSearchText] = useState('')
  const [creating, setCreating] = useState(false)
  const [creationDirty, setCreationDirty] = useState(false)
  const [collecting, setCollecting] = useState(false)
  const [editing, setEditing] = useState<RadioShow | null>(null)
  const categorySelection = useCategorySelection(editing?.id ?? null, browser)
  const [draft, setDraft] = useState<{ channel: string; customMarkdown: string; tags: string[] }>({ channel: '', customMarkdown: '', tags: [] })
  const [tagInput, setTagInput] = useState('')
  const [pending, setPending] = useState<Pending | null>(null)
  const [folderDirty, setFolderDirty] = useState(false)
  const [tagCatalog, setTagCatalog] = useState<TagCatalog | null>(null)
  const [tagError, setTagError] = useState('')
  const [managingTags, setManagingTags] = useState(false)
  const [tagDirty, setTagDirty] = useState(false)
  const [tagSaving, setTagSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const busy = pending !== null || tagSaving
  const channel = editing?.source === 'local' ? draft.channel.trim() || radioEpisodeTitle(editing) : undefined
  const dirty = Boolean(editing && (draft.customMarkdown !== editing.customMarkdown
    || (channel !== undefined && channel !== editing.title)
    || JSON.stringify(draft.tags) !== JSON.stringify(editing.tags ?? []) || tagInput.trim() || categorySelection.dirty))
  const itemSearch = searchText.trim().toLowerCase()
  const knownTags = [...new Set(shows.flatMap((show) => show.tags ?? []))]
  const tagGroups = groupTags(tagCatalog?.categories ?? [], [...knownTags, ...(tagCatalog?.categories.flatMap((group) => group.tags) ?? [])])
  const items = shows.map((show) => ({ ...show, cover: show.cover && adminLibraryAsset(show.cover) }))
  const categoryItems = items.map((show) => ({ id: show.id, title: radioEpisodeTitle(show), detail: radioByline(show), cover: show.cover }))
  const orderedItems = orderResources(items, ordering.orders?.radio)
  const visible = orderResources(orderedItems.filter((item) => browser.includesItem(item.id)
    && (!itemSearch || matchesSearch(radioSearchText(item), itemSearch))), browser.category?.itemOrder)

  useEffect(() => { onDirty(dirty || creationDirty || folderDirty || tagDirty || busy) }, [busy, dirty, creationDirty, folderDirty, tagDirty, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])
  useEffect(() => {
    const controller = new AbortController()
    adminRequest<RadioLibrary>(`${endpoint}/shows`, undefined, controller.signal).then((value) => {
      if (!controller.signal.aborted) { setShows(value.shows); setShowsLoaded(true); setReadError('') }
    }).catch((reason) => { if (!controller.signal.aborted) setReadError(errorMessage(reason)) })
    adminRequest<unknown>('/cms/tag_catalog?module=radio', undefined, controller.signal).then((value) => {
      if (!isTagCatalog(value)) throw new Error('电台标签分类格式不正确。')
      if (!controller.signal.aborted) { setTagCatalog(value); setTagError('') }
    }).catch((reason) => { if (!controller.signal.aborted) setTagError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, revision])

  function closeCreation() {
    if (busy || (creationDirty && !window.confirm('修改尚未保存，确定放弃吗？'))) return
    setCreating(false)
    setCreationDirty(false)
  }

  function createdShow() {
    ordering.reload()
    setSearchText('')
    setReadError('')
    setRevision((value) => value + 1)
    if (browser.category) browser.retry()
    setCreating(false)
    setCreationDirty(false)
    setMessage('节目资料已保存。')
  }

  function clearLookupFeedback() { setError(''); setMessage('') }

  async function collect(item: RadioSourceShow, episodeSelection?: RadioEpisodeSelection) {
    if (busy) return false
    setPending('collect')
    setError('')
    try {
      const category = browser.category
      const show = await adminRequest<RadioShow>(`${endpoint}/shows`, { kind: item.kind, source: item.source, item, episodeSelection, categoryId: category?.id })
      setShows((current) => [show, ...current.filter((row) => row.id !== show.id)])
      ordering.reload()
      if (category) browser.retry()
      setMessage(`已收录「${radioEpisodeTitle(show)}」`)
      return true
    } catch (reason) { setError(errorMessage(reason)); return false }
    finally { setPending(null) }
  }

  function openEditor(show: RadioShow | null) {
    setEditing(show)
    if (show) setDraft({ channel: show.title, customMarkdown: show.customMarkdown, tags: show.tags ?? [] })
    setTagInput('')
    categorySelection.reset()
    setError('')
    setMessage('')
  }

  function canLeaveEditor() {
    return !busy && (!dirty || window.confirm('修改尚未保存，确定放弃吗？'))
  }

  function inputTags() {
    return tagInput.split(/[,，、;；\n]+/).map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean)
  }

  function nextTags(added: string[]) {
    const next = orderResourceTags([...new Set([...draft.tags, ...added])], tagGroups)
    if (next.length > 100 || next.some((tag) => tag.length > 64)) throw new Error('最多添加 100 个标签，每个标签不超过 64 字。')
    return next
  }

  function addTags(added = inputTags()) {
    if (!added.length) return
    try {
      const tags = nextTags(added)
      setDraft((current) => ({ ...current, tags }))
      setTagInput('')
      setError('')
    } catch (reason) { setError(errorMessage(reason)) }
  }

  async function edit(action: 'save' | 'remove') {
    if (!editing || busy || (action === 'save' && !dirty)) return
    if (action === 'remove' && !window.confirm(`删除「${radioEpisodeTitle(editing)}」？`)) return
    setPending(action)
    setError('')
    setMessage('')
    try {
      if (action === 'remove') {
        await adminRequest(`${endpoint}/shows/update`, { id: editing.id, remove: true })
        setShows((current) => current.filter(({ id }) => id !== editing.id))
        browser.retry()
        openEditor(null)
      } else {
        if (categorySelection.dirty) await categorySelection.save()
        const tags = nextTags(inputTags())
        const changes = {
          ...(channel !== undefined && channel !== editing.title ? { title: channel } : {}),
          ...(JSON.stringify(tags) !== JSON.stringify(editing.tags ?? []) ? { tags } : {}),
          ...(draft.customMarkdown !== editing.customMarkdown ? { customMarkdown: draft.customMarkdown } : {}),
        }
        if (Object.keys(changes).length) {
          await adminRequest(`${endpoint}/shows/update`, { id: editing.id, ...changes,
            ...(changes.title === undefined ? {} : { previousTitle: editing.title }) })
          setShows((current) => current.map((row) => row.id === editing.id ? { ...row, ...changes } : row))
        }
        openEditor(null)
      }
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(null) }
  }

  return <div className="admin-films-workspace">
    <section className="admin-film-library" aria-labelledby="radio-library-heading">
      <AdminLibraryHeading id="radio-library-heading" title="我的电台" count={browser.categories?.length ?? 0}
        autoTags={autoTags} disabled={busy} />
      <ResourceCategoryManager browser={browser} unit="档节目" items={categoryItems} disabled={busy} onDirty={setFolderDirty}
        onBrowse={() => setSearchText('')}>
        <Button type="button" variant="outline" size="touch" disabled={busy || (Boolean(browser.selectedId) && !showsLoaded)}
          onClick={() => { setManagingTags(true); setError(''); setMessage('') }}><TagsIcon data-icon="inline-start" />标签管理</Button>
      </ResourceCategoryManager>
    </section>
    <section className="admin-resource-panel" aria-label="电台管理">
      <div className="admin-album-heading"><h2>{browser.title}</h2><span>{visible.length} 档节目</span></div>
      <div className="flex flex-wrap items-center gap-3">
        <AdminResourceSearch label={searchLabels.radio} value={searchText} onChange={setSearchText} />
        {browser.category ? <CategoryItemOrderButton browser={browser} items={categoryItems} disabled={busy} /> : !browser.isUncategorized &&
          <ResourceOrderButton ordering={ordering} categories={browser.categories} scope="radio" label="全部排序" items={categoryItems} disabled={busy} />}
        <div className="admin-resource-actions ml-auto flex flex-wrap items-center justify-end gap-2">
          {!browser.isUncategorized ? <>
            <Button type="button" variant="outline" size="touch" disabled={busy}
              onClick={() => { setMessage(''); setError(''); setCreating(true) }}><PlusIcon data-icon="inline-start" /><AdminActionLabel short="自建">自建节目</AdminActionLabel></Button>
            <Button type="button" variant="outline" size="touch" disabled={busy}
              onClick={() => { clearLookupFeedback(); setCollecting(true) }}><PlusIcon data-icon="inline-start" /><AdminActionLabel short="收录">收录节目</AdminActionLabel></Button>
          </> : null}
        </div>
      </div>
      {!collecting && !editing && !managingTags && message ? <p className="admin-help" role="status">{message}</p> : null}
      {!collecting && !editing && !managingTags && error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
      {readError ? <AdminNotice title="无法读取电台" error><p>{readError}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => setRevision((value) => value + 1)}>重新读取</Button>
      </AdminNotice> : <AdminResourceList key={`${browser.selectedId}:${itemSearch}`} label="电台列表">
        <AdminResourceGrid layout="radio" items={visible} tagCategories={tagGroups}
          title={radioEpisodeTitle} detail={(show) => [radioByline(show), radioSources[show.source]]}
          cover={(show) => <AdminImage key={show.cover} src={show.cover || null} alt="" fallbackIcon={RadioIcon} />}
          onEdit={openEditor} disabled={busy} icon={RadioIcon} unit="档节目" uncategorized={browser.isUncategorized}
          empty={itemSearch ? '没有匹配的节目' : browser.isUncategorized ? '没有未分类节目' : '还没有收录节目'} />
      </AdminResourceList>}
    </section>
    <Dialog open={managingTags} onOpenChange={(open) => {
      if (!open && !tagSaving && (!tagDirty || window.confirm('修改尚未保存，确定放弃吗？'))) setManagingTags(false)
    }}>
      <DialogContent className="admin-tag-dialog sm:max-w-none" showCloseButton={!tagSaving}>
        <DialogHeader className="pr-7"><DialogTitle>标签管理</DialogTitle><DialogDescription>管理所有电台节目的标签，分类调整会同步到所有电台类别。</DialogDescription></DialogHeader>
        {tagError ? <AdminNotice title="无法读取标签" error><p>{tagError}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => { setTagError(''); setRevision((value) => value + 1) }}>重新读取</Button>
        </AdminNotice> : tagCatalog ? <TagCategoryManager module="radio" catalog={tagCatalog} tags={knownTags} onDirty={setTagDirty}
          onSaving={setTagSaving} onSaved={(value, changes) => {
            setTagCatalog(value)
            if (changes.length) setShows((current) => current.map((row) => ({ ...row, tags: transformCustomTags(row.tags ?? [], changes) })))
            browser.retry()
            setTagDirty(false)
            setManagingTags(false)
            setMessage('标签管理已保存。')
          }} /> : <p className="admin-help" role="status">正在读取标签…</p>}
      </DialogContent>
    </Dialog>
    <Dialog open={creating} onOpenChange={(open) => { if (!open) closeCreation() }}>
      {creating ? <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!busy}>
        <DialogHeader><DialogTitle>自建节目</DialogTitle></DialogHeader>
        <LocalMediaForm kind="radio" categoryId={browser.category?.id} onCancel={closeCreation} onDirty={setCreationDirty}
          onSaving={(saving) => setPending(saving ? 'create' : null)} onSaved={createdShow} />
      </DialogContent> : null}
    </Dialog>
    <Dialog open={collecting} onOpenChange={(open) => {
      if (!open && !busy) { setCollecting(false); clearLookupFeedback() }
    }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" showCloseButton={!busy}>
        <DialogHeader><DialogTitle>收录节目</DialogTitle><DialogDescription>{browser.category?.title}</DialogDescription></DialogHeader>
        {collecting ? <RadioSourceLookup savedShows={shows} busy={busy} collect={collect}
          error={error} message={message} onSearch={clearLookupFeedback} /> : null}
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open && canLeaveEditor()) openEditor(null) }}>
      {editing ? <DialogContent className="admin-resource-editor-dialog admin-audio-editor-dialog sm:max-w-md" showCloseButton={!busy}>
        <ResourceEditorPager items={visible} itemId={editing.id} label="节目" unit="个" disabled={busy} onBeforeNavigate={canLeaveEditor}
          onNavigate={(id) => openEditor(visible.find((show) => show.id === id) ?? null)}>
          <form id="radio-edit" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void edit('save') }}>
            <div className="flex items-end justify-between gap-2 pr-7">
              <DialogHeader className="min-w-0">
                <DialogTitle>编辑节目</DialogTitle>
                <DialogDescription className="wrap-anywhere">
                  <span className="block">{radioEpisodeTitle(editing)}</span>
                  <span className="block">{radioByline(editing)}</span>
                </DialogDescription>
              </DialogHeader>
            </div>
            <div className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted [&_img]:size-full [&_img]:object-cover">
              <AdminImage key={editing.cover} src={editing.cover || null} alt="" fallback={<RadioIcon className="size-8 text-muted-foreground" />} />
            </div>
            {editing.source === 'local' ? <Field>
              <FieldLabel htmlFor="radio-edit-channel">频道</FieldLabel>
              <Input id="radio-edit-channel" value={draft.channel} maxLength={300} disabled={busy}
                onChange={(event) => setDraft((current) => ({ ...current, channel: event.target.value }))} />
            </Field> : null}
            <ResourceEditTabs
              tags={<ResourceTagEditor title="这档节目的标签" orderLabel="节目标签" tags={draft.tags} input={tagInput} groups={tagGroups} disabled={busy}
                onChange={(tags) => setDraft((current) => ({ ...current, tags }))} onInputChange={setTagInput}
                onAddInput={addTags} onAddTag={(tag) => addTags([tag])} />}
              categories={<CategoryMembershipField browser={browser} targetId={editing.id} selected={categorySelection.selection}
                onToggle={categorySelection.toggle} disabled={busy} />}
              text={<MediaTextEditor value={draft.customMarkdown} disabled={busy} onSave={() => void edit('save')}
                onChange={(customMarkdown) => setDraft((current) => ({ ...current, customMarkdown }))} />}
            />
            {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
            {message ? <AdminNotice title={message} /> : null}
          </form>
          <ResourceEditorActions inline={(children) => <DialogFooter>{children}</DialogFooter>}>
            <Button type="submit" form="radio-edit" size="touch" disabled={busy || !dirty}>保存</Button>
            <Button type="button" size="touch" variant="outline" disabled={busy} onClick={() => { if (canLeaveEditor()) openEditor(null) }}>取消</Button>
            <Button type="button" variant="destructive-link" size="sm" disabled={busy} onClick={() => void edit('remove')}>删除节目</Button>
          </ResourceEditorActions>
        </ResourceEditorPager>
      </DialogContent> : null}
    </Dialog>
  </div>
}
