/** 管理网站条目、类别和图标，支持按链接获取公开资料。 */

import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react'
import { LoaderCircleIcon, PlusIcon, SaveIcon, SearchIcon, TagsIcon } from 'lucide-react'
import { WebsiteIcon } from '@/components/website-icon'
import { WebsiteWindowIcon } from '@/components/website-window-icon'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { orderResources } from '@/lib/resource-order'
import { searchLabels, websiteSearchText } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { spaceIndex, websiteUrl, type SpaceSnapshot, type Website, type WebsiteDraft } from '@/lib/space'
import { groupTags, isTagCatalog, orderResourceTags, type TagCatalog, type TagCategory } from '@/lib/tag-categories'
import { AdminIconButton, AdminNotice } from './admin-ui'
import { AdminError, errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminResourceGrid, AdminResourceList, AdminResourceSearch } from './resource-browser'
import { CategoryMembershipField, ResourceEditTabs } from './resource-edit-layout'
import { useCategorySelection, type CategorySelection } from './use-category-selection'
import { ResourceOrderButton } from './resource-order'
import { useResourceOrders } from './use-resource-orders'
import { CategoryItemOrderButton, ResourceCategoryManager } from './resource-category-manager'
import { ResourceEditorActions, ResourceEditorPager } from './resource-editor-pager'
import { ResourceTagEditor } from './resource-tag-editor'
import { TagCategoryManager } from './tag-category-manager'
import { useResourceCategories } from './use-resource-categories'
import type { ResourceCategoryBrowser } from './use-resource-categories'

const endpoint = '/space/bookmarks'
const emptyIndex = { websites: [] }

export function SpaceManager({ onDirty }: { onDirty: (value: boolean) => void }) {
  const { request: adminRequest, online } = useCollectionBackend()
  const [snapshot, setSnapshot] = useState<SpaceSnapshot | null>(null)
  const [catalog, setCatalog] = useState<TagCatalog | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [search, setSearch] = useState('')
  const [revision, setRevision] = useState(0)
  const [editorCycle, setEditorCycle] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [folderDirty, setFolderDirty] = useState(false)
  const [managingTags, setManagingTags] = useState(false)
  const [tagDirty, setTagDirty] = useState(false)
  const [tagSaving, setTagSaving] = useState(false)
  const [pending, setPending] = useState<'save' | 'delete' | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Website | null>(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [message, setMessage] = useState('')
  const creationId = useRef<string | null>(null)
  const browser = useResourceCategories('space', '网站')
  const { websites } = useMemo(() => snapshot ? spaceIndex(snapshot) : emptyIndex, [snapshot])
  const ordering = useResourceOrders()
  const query = useDeferredValue(search.trim().toLowerCase())
  const orderedWebsites = orderResources(websites, ordering.orders?.space)
  const orderItems = orderedWebsites.map(({ id, name, icon }) => ({ id, title: name, cover: websiteUrl(icon)?.href }))
  const matching = orderedWebsites.filter((website) => browser.includesItem(website.id)
    && (!query || matchesSearch(websiteSearchText(website), query)))
  const visible = orderResources(matching, browser.category?.itemOrder)
  const target = websites.find((website) => website.id === selected) ?? null
  const categorySelection = useCategorySelection(target?.id ?? null, browser)
  const editorOpen = creating || selected !== null
  const tags = useMemo(() => [...new Set([
    ...websites.flatMap((website) => website.tags), ...(catalog?.categories.flatMap((group) => group.tags) ?? []),
  ])], [websites, catalog])
  const tagGroups = useMemo(() => groupTags(catalog?.categories ?? [], tags), [catalog, tags])

  useEffect(() => { onDirty(dirty || folderDirty || tagDirty || tagSaving || Boolean(pending)) }, [dirty, folderDirty, tagDirty, tagSaving, pending, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([
      adminRequest<SpaceSnapshot>(endpoint, undefined, controller.signal),
      adminRequest<unknown>('/cms/tag_catalog?module=space', undefined, controller.signal),
    ]).then(([tree, groups]) => {
      if (controller.signal.aborted) return
      if (!Array.isArray(tree.root) || typeof tree.revision !== 'string' || !isTagCatalog(groups)) throw new Error('网站收藏或标签分类格式不正确')
      setSnapshot(tree); setCatalog(groups)
    }).catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)) })
    return () => controller.abort()
  }, [adminRequest, revision])

  function reload() {
    if (dirty && !window.confirm('重新读取会放弃尚未保存的网站修改，继续吗？')) return
    setDirty(false); setSnapshot(null); setError(''); setConflict(false)
    setRevision((value) => value + 1)
  }

  function edit(id: string | null) {
    creationId.current = null
    setSelected(id); setCreating(id === null); setDirty(false); setError(''); setConflict(false); setMessage('')
  }

  function closeEditor(open: boolean) {
    if (open || pending || (dirty && !window.confirm('网站资料尚未保存，确定放弃修改吗？'))) return
    creationId.current = null
    setSelected(null); setCreating(false); setDirty(false)
    if (snapshot) { setError(''); setConflict(false) }
  }

  function changeTagManager(open: boolean) {
    if (!open && (tagSaving || (tagDirty && !window.confirm('标签管理尚未保存，确定关闭吗？')))) return
    setTagDirty(false); setManagingTags(open)
  }

  async function save(data: WebsiteDraft) {
    if (!snapshot || pending || (!creating && !target)) return
    setPending('save'); setError(''); setConflict(false); setMessage('')
    try {
      if (categorySelection.dirty) await categorySelection.save()
      if (creating && !creationId.current) {
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        creationId.current = `sn_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
      }
      const id = creating ? creationId.current! : target!.id
      const tree = await adminRequest<SpaceSnapshot>(endpoint, { id, action: creating ? 'create' : 'update', revision: snapshot.revision, data })
      let notice = '网站已保存。'
      if (creating) {
        setSearch('')
        ordering.reload()
        try { await browser.addItem(id) }
        catch (reason) { notice = `网站已保存。加入类别失败，${errorMessage(reason)}` }
      }
      creationId.current = null
      setSnapshot(tree); setSelected(id); setCreating(false); setDirty(false); setMessage(notice)
      setEditorCycle((value) => value + 1)
    } catch (reason) {
      setError(errorMessage(reason)); setConflict(reason instanceof AdminError && reason.code === 'snapshot_conflict')
    } finally { setPending(null) }
  }

  async function remove() {
    if (!snapshot || !deleteTarget || pending) return
    setPending('delete'); setError(''); setConflict(false); setMessage('')
    try {
      const tree = await adminRequest<SpaceSnapshot>(endpoint, { id: deleteTarget.id, action: 'delete', revision: snapshot.revision })
      setSnapshot(tree); setDeleteTarget(null); setSelected(null); setDirty(false); browser.retry()
      setMessage(online ? '删除草稿已保存。' : '网站已删除。')
    } catch (reason) {
      setError(errorMessage(reason)); setConflict(reason instanceof AdminError && reason.code === 'snapshot_conflict')
    } finally { setPending(null) }
  }

  const errorNotice = error && !deleteTarget ? <AdminNotice title="操作未完成" error>
    <p>{error}</p>{!snapshot || conflict ? <Button variant="outline" size="sm" className="mt-3" disabled={Boolean(pending)} onClick={reload}>重新读取</Button> : null}
  </AdminNotice> : null
  const saveNotice = message ? <AdminNotice title={message} /> : null
  const editor = <>
    {errorNotice}{saveNotice}
    {snapshot && (creating || target) ? <WebsiteEditor key={editorCycle} website={target} tagGroups={tagGroups} categoryBrowser={browser}
      categorySelection={categorySelection}
      pending={Boolean(pending)} onDirty={setDirty} onSave={(data) => void save(data)}
      onDelete={() => { setError(''); setConflict(false); setDeleteTarget(target) }} />
      : snapshot ? <p className="admin-help">找不到这个网站。</p> : !error ? <Skeleton className="h-40 rounded-xl" aria-label="正在读取网站" aria-busy="true" /> : null}
  </>

  return <>
    {!editorOpen ? <>{errorNotice}{saveNotice}</> : null}
    <div className="admin-films-workspace">
      <section className="admin-film-library" aria-labelledby="space-list-heading">
        <div className="admin-film-list-heading"><h2 id="space-list-heading">我的网站<small>{browser.categories?.length ?? 0}类</small></h2></div>
        <ResourceCategoryManager browser={browser} unit="个网站" resources={websites}
          items={orderedWebsites.flatMap(({ id, name, url, icon }) => websiteUrl(url) ? [{ id, title: name, detail: url, cover: websiteUrl(icon)?.href }] : [])}
          disabled={!snapshot || Boolean(pending) || tagSaving} onDirty={setFolderDirty} onBrowse={() => setSearch('')}>
          <Button variant="outline" size="touch" disabled={!snapshot || !catalog || Boolean(pending)} onClick={() => changeTagManager(true)}><TagsIcon data-icon="inline-start" />标签管理</Button>
        </ResourceCategoryManager>
      </section>
      <section className="admin-resource-panel" aria-label="网站管理">
        {snapshot ? <>
          <div className="admin-album-heading"><h2>{browser.title}</h2><span>{visible.length} 个网站</span></div>
          <div className="flex flex-wrap items-center gap-3">
            <AdminResourceSearch label={searchLabels.space} value={search} onChange={setSearch} />
            {browser.category ? <CategoryItemOrderButton browser={browser} items={orderItems} disabled={Boolean(pending) || tagSaving} />
              : !browser.isUncategorized && <ResourceOrderButton ordering={ordering} categories={browser.categories} scope="space" label="全部排序" items={orderItems} disabled={Boolean(pending) || tagSaving} />}
            {!browser.isUncategorized ? <AdminIconButton variant="outline" label="添加网站" className="ml-auto" disabled={Boolean(pending)} onClick={() => edit(null)}>
              <PlusIcon data-icon="inline-start" />
            </AdminIconButton> : null}
          </div>
          <AdminResourceList key={JSON.stringify([browser.selectedId, query])} label="网站列表">
            <AdminResourceGrid layout="space" items={visible} uncategorized={browser.isUncategorized} title={(website) => website.name} tagCategories={tagGroups}
              detail={(website) => websiteUrl(website.url)?.hostname || website.url}
              cover={(website) => <WebsiteIcon key={website.icon} icon={website.icon} />}
              onEdit={(website) => edit(website.id)} disabled={Boolean(pending)} icon={WebsiteWindowIcon} unit="个"
              empty={query ? '没有匹配的网站' : browser.isUncategorized ? '没有未分类网站' : browser.category ? '这个类别还没有网站' : '还没有网站'} />
          </AdminResourceList>
        </> : !error ? <Skeleton className="aspect-3/2 rounded-xl" /> : null}
      </section>
    </div>
    <Dialog open={editorOpen} onOpenChange={closeEditor}>
      <DialogContent className={target ? 'admin-resource-editor-dialog sm:max-w-2xl' : 'max-h-[90dvh] overflow-y-auto sm:max-w-2xl'} showCloseButton={!pending}>
        <DialogHeader className="sr-only"><DialogTitle>{creating ? '添加网站' : '编辑网站'}</DialogTitle></DialogHeader>
        {target ? <ResourceEditorPager items={visible} itemId={target.id} label="网站" unit="个" disabled={Boolean(pending)}
          onBeforeNavigate={() => !dirty || window.confirm('网站资料尚未保存，确定放弃修改并切换网站吗？')} onNavigate={edit}>
          {editor}
        </ResourceEditorPager> : editor}
        <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open && pending !== 'delete') setDeleteTarget(null) }}>
          <DialogContent showCloseButton={false}><DialogHeader><DialogTitle>删除网站</DialogTitle><DialogDescription>将删除「{deleteTarget?.name}」。</DialogDescription></DialogHeader>
            {error ? <AdminNotice title="删除未完成" error>{error}</AdminNotice> : null}
            <DialogFooter><Button variant="outline" size="touch" disabled={Boolean(pending)} onClick={() => setDeleteTarget(null)}>不删了</Button>
              <Button variant="destructive" size="touch" disabled={Boolean(pending)} onClick={() => void remove()}>{pending === 'delete' ? '正在删除' : '确认删除'}</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
    <Dialog open={managingTags} onOpenChange={changeTagManager}>
      <DialogContent className="admin-tag-dialog sm:max-w-none"><DialogHeader><DialogTitle>标签管理</DialogTitle></DialogHeader>
        {managingTags && catalog ? <TagCategoryManager module="space" catalog={catalog} tags={tags} onDirty={setTagDirty} onSaving={setTagSaving}
          onSaved={(value) => {
            setCatalog(value); setTagDirty(false); setManagingTags(false); setDirty(false); setSnapshot(null); browser.retry()
            setError(''); setConflict(false); setMessage('网站标签已保存。'); setRevision((current) => current + 1)
          }} /> : null}
      </DialogContent>
    </Dialog>
  </>
}

function draftOf(website: Website | null): WebsiteDraft {
  if (!website) return { name: '', url: '', content: '', icon: '', tags: [] }
  const { name, url, content, icon, tags } = website
  return { name, url, content, icon, tags }
}

type WebsiteMetadata = { title: string; description: string; icon_url: string; google_icon: string; fetched: boolean; warning?: string }
const metadataFields = ['name', 'content', 'icon'] as const

function WebsiteEditor({ website, tagGroups, categoryBrowser, categorySelection, pending, onDirty, onSave, onDelete }: {
  website: Website | null; tagGroups: TagCategory[]; categoryBrowser: ResourceCategoryBrowser
  categorySelection: CategorySelection; pending: boolean
  onDirty: (value: boolean) => void; onSave: (data: WebsiteDraft) => void; onDelete: () => void
}) {
  const { request: adminRequest, isPrivateResource } = useCollectionBackend()
  const privateSite = website && isPrivateResource?.('space', website.id)
  const formId = useId()
  const [baseline] = useState(() => draftOf(website))
  const [{ draft }, setEditor] = useState({ draft: baseline, filledFields: [] as (typeof metadataFields)[number][] })
  const [tagInput, setTagInput] = useState('')
  const [lookup, setLookup] = useState<{ url: string; loading: boolean; error?: string } | null>(null)
  const lookupRequest = useRef<AbortController | null>(null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline) || Boolean(tagInput.trim()) || categorySelection.dirty
  const urlText = draft.url.trim()
  const url = urlText ? websiteUrl(urlText.includes('://') ? urlText : `https://${urlText}`) : null
  const fetchingMetadata = Boolean(lookup?.loading)

  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])
  useEffect(() => () => lookupRequest.current?.abort(), [])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  function update(fields: Partial<WebsiteDraft>) {
    setEditor((current) => ({
      draft: { ...current.draft, ...fields },
      filledFields: current.filledFields.filter((field) => !(field in fields)),
    }))
  }
  function changeUrl(value: string) {
    lookupRequest.current?.abort()
    lookupRequest.current = null
    setLookup(null)
    setEditor((current) => {
      const next = { ...current.draft, url: value }
      if (value.trim() === current.draft.url.trim()) return { ...current, draft: next }
      for (const field of current.filledFields) next[field] = ''
      return { draft: next, filledFields: [] }
    })
  }
  async function fetchMetadata(manual = false) {
    if (privateSite || !url || pending || lookupRequest.current || (!manual && (urlText === baseline.url.trim() || urlText === lookup?.url))) return
    const controller = new AbortController()
    lookupRequest.current = controller
    setLookup({ url: urlText, loading: true })
    try {
      const metadata = await adminRequest<WebsiteMetadata>('/space/fetch_meta', { url: urlText }, controller.signal)
      if (controller.signal.aborted) return
      if (metadata.fetched === false) throw new Error(metadata.warning || '未能搜取网站信息，可重试或手动填写。')
      const icon = [metadata.icon_url, metadata.google_icon].find((value) => websiteUrl(value)) || ''
      const values = { name: metadata.title, content: metadata.description, icon }
      setEditor((current) => {
        if (current.draft.url.trim() !== urlText) return current
        const next = { ...current.draft }
        const filled = [...current.filledFields]
        for (const field of metadataFields) {
          const automatic = filled.includes(field)
          if (next[field] === draft[field] && (!next[field].trim() || automatic) && values[field]) {
            next[field] = values[field]
            if (!automatic) filled.push(field)
          }
        }
        return { draft: next, filledFields: filled }
      })
      setLookup({ url: urlText, loading: false })
    } catch (error) {
      if (!controller.signal.aborted) setLookup({ url: urlText, loading: false, error: errorMessage(error) })
    } finally {
      if (lookupRequest.current === controller) lookupRequest.current = null
    }
  }
  function withNewTags() {
    return orderResourceTags([...new Set([...draft.tags, ...tagInput.split(/[,，、;；\n]+/).map((tag) => tag.trim()).filter(Boolean)])], tagGroups)
  }
  function addTags() {
    update({ tags: withNewTags() }); setTagInput('')
  }
  function addTag(tag: string) {
    update({ tags: orderResourceTags([...draft.tags, tag], tagGroups) }); setTagInput('')
  }

  return <form id={formId} className="max-w-3xl" onSubmit={(event) => { event.preventDefault(); if (urlText && !pending && !lookupRequest.current) onSave({ ...draft, tags: withNewTags() }) }}>
    <div className="admin-custom-heading pr-8">
      <div className="flex min-w-0 items-center gap-3"><WebsiteIcon key={draft.icon} icon={draft.icon} /><h2 className="break-words">{website?.name || '添加网站'}</h2></div>
    </div>
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="site-url">网址</FieldLabel>
        <div className="flex items-center gap-2">
          <Input id="site-url" className="h-11 min-w-0 flex-1" inputMode="url" autoComplete="off" placeholder="https://" value={draft.url} maxLength={2048} required disabled={pending}
            onChange={(event) => changeUrl(event.target.value)} onBlur={(event) => { if (event.relatedTarget?.id !== 'site-fetch') void fetchMetadata() }} />
          {!privateSite ? <AdminIconButton id="site-fetch" variant="outline" label={fetchingMetadata ? '搜取中…' : '搜取信息'}
            disabled={pending || fetchingMetadata || !url} onClick={() => void fetchMetadata(true)}>
            {fetchingMetadata ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SearchIcon data-icon="inline-start" />}
          </AdminIconButton> : null}
        </div>
        {lookup?.error ? <FieldDescription className="text-destructive" role="status">{lookup.error}</FieldDescription> : null}
      </Field>
      <Field><FieldLabel htmlFor="site-name">网站名称</FieldLabel><Input id="site-name" placeholder="留空时使用域名" value={draft.name} maxLength={200} disabled={pending} onChange={(event) => update({ name: event.target.value })} /></Field>
      <Field><FieldLabel htmlFor="site-icon">图标链接</FieldLabel><Input id="site-icon" inputMode="url" value={draft.icon} maxLength={2048} disabled={pending} onChange={(event) => update({ icon: event.target.value })} /></Field>
    </FieldGroup>
    <ResourceEditTabs
      tags={<ResourceTagEditor title="网站标签" orderLabel="网站标签" tags={draft.tags} input={tagInput} groups={tagGroups} disabled={pending}
        onChange={(tags) => update({ tags })} onInputChange={setTagInput} onAddInput={addTags} onAddTag={addTag} />}
      categories={<CategoryMembershipField browser={categoryBrowser} targetId={website?.id ?? null} selected={categorySelection.selection}
        onToggle={categorySelection.toggle} disabled={pending} />}
      text={<FieldGroup><Field><FieldLabel htmlFor="site-description">简介</FieldLabel>
        <Textarea id="site-description" rows={3} value={draft.content} maxLength={2000} disabled={pending} onChange={(event) => update({ content: event.target.value })} /></Field></FieldGroup>}
    />
    <ResourceEditorActions inline={(actions) => <div className="admin-save-bar"><div className="admin-save-actions">{actions}</div></div>}>
      <Button type="submit" form={formId} size="touch" disabled={pending || fetchingMetadata || !urlText || Boolean(website && !dirty)}>{pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}保存资料</Button>
      {website ? <Button type="button" variant="destructive-link" size="sm" disabled={pending} onClick={onDelete}>删除网站</Button> : null}
    </ResourceEditorActions>
  </form>
}
