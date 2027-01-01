/** 管理三个作品模块的列表、类别、来源和正文编辑。 */

import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { LoaderCircleIcon, PlusIcon, TagsIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { activeFilmProvider, sourceNames, type SourceProvider, type TokenProvider } from '@/lib/catalog-source'
import { isWorkLibraryData, libraryWorks, type Work } from '@/lib/library-types'
import { orderResources } from '@/lib/resource-order'
import { workSearchLabel, workSearchText } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, isTagCatalog, type TagCatalog } from '@/lib/tag-categories'
import { workIcons } from '@/lib/viewer-pages'
import { workCollections, type WorkCollection } from '@/lib/work-collections'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminActionLabel, AdminImage, AdminNotice } from './admin-ui'
import { CustomContentEditor } from './custom-content-editor'
import { AdminLibraryHeading, AdminResourceGrid, AdminResourceList, AdminResourceSearch, type AutoTagPreference } from './resource-browser'
import { CategoryItemOrderButton, ResourceCategoryManager } from './resource-category-manager'
import { ResourceEditorPager } from './resource-editor-pager'
import { ResourceOrderButton } from './resource-order'
import { useResourceOrders } from './use-resource-orders'
import { publicWorkNodes, type WorkNode } from './types'
import { WorkSourceLookup } from './work-source-lookup'
import { TagCategoryManager } from './tag-category-manager'
import { useResourceCategories } from './use-resource-categories'

export function WorksManager({ collection, configured, onSettings, onDirty, autoTags }: {
  collection: WorkCollection; configured: Record<SourceProvider, boolean>
  onSettings: (provider: TokenProvider) => void; onDirty: (value: boolean) => void
  autoTags: AutoTagPreference
}) {
  const { request: adminRequest, asset: adminLibraryAsset, readIndex, online } = useCollectionBackend()
  const { label, titleField, unit, itemName } = workCollections[collection]
  const createLabel = `自建${label}资料`
  const collectLabel = `收录${label}资料`
  const Icon = workIcons[collection]
  const isFilm = collection === 'videos'
  const [nodes, setNodes] = useState<WorkNode[] | null>(null)
  const [works, setWorks] = useState<Work[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [creation, setCreation] = useState<'custom' | 'source' | null>(null)
  const [search, setSearch] = useState('')
  const query = useDeferredValue(search.trim().toLowerCase())
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const [joiningCategory, setJoiningCategory] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<WorkNode | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [dirty, setDirty] = useState(false)
  const [folderDirty, setFolderDirty] = useState(false)
  const [catalog, setCatalog] = useState<TagCatalog | null>(null)
  const categories = catalog?.categories || null
  const [managingTags, setManagingTags] = useState(false)
  const [categoryDirty, setCategoryDirty] = useState(false)
  const [categorySaving, setCategorySaving] = useState(false)
  const browser = useResourceCategories(collection, collection === 'literature' ? itemName : label)
  const ordering = useResourceOrders()
  const busy = saving || deleting || joiningCategory
  useEffect(() => { onDirty(dirty || folderDirty || categoryDirty || categorySaving || busy) }, [dirty, folderDirty, categoryDirty, categorySaving, busy, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([
      adminRequest<{ root: WorkNode[] }>(`/cms/fetch?module=${collection}`, undefined, controller.signal),
      adminRequest<unknown>(`/cms/tag_catalog?module=${collection}`, undefined, controller.signal),
    ]).then(([tree, groups]) => {
      if (controller.signal.aborted) return
        if (!Array.isArray(tree.root)) throw new Error(`${label}索引格式不正确`)
        if (!isTagCatalog(groups)) throw new Error('标签分类格式不正确，请检查分类数据')
        setNodes(publicWorkNodes(tree.root))
        setCatalog(groups)
      }).catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)) })
    readIndex(`library/${collection}.json`, controller.signal)
      .then((value) => {
        if (isWorkLibraryData(value) && !controller.signal.aborted) setWorks(libraryWorks(value))
      })
      .catch(() => { /* Existing cover metadata remains usable when the preview snapshot is unavailable. */ })
    return () => controller.abort()
  }, [adminRequest, collection, label, readIndex, revision])

  const order = ordering.orders?.[collection]
  const orderedNodes = useMemo(() => orderResources(nodes ?? [], order), [nodes, order])
  const categoryOrder = browser.category?.itemOrder
  const { includesItem } = browser
  const visible = useMemo(() => orderResources(orderedNodes.filter((node) => {
    if (!includesItem(node.id)) return false
    return !query || matchesSearch(workSearchText(node), query)
  }), categoryOrder), [orderedNodes, query, includesItem, categoryOrder])
  const posters = useMemo(() => new Map(works.map(({ id, poster }) => [id, poster])), [works])
  const coverFor = (id: string) => {
    const poster = posters.get(id)
    return poster ? adminLibraryAsset(poster.thumb) : null
  }
  const categoryItems = orderedNodes.map(({ id, title }) => ({ id, title, cover: coverFor(id) }))
  const knownTags = useMemo(() => [...new Set([...(nodes?.flatMap((node) => node.tags || []) || []), ...(categories?.flatMap((group) => group.tags) || [])])], [nodes, categories])
  const tagGroups = useMemo(() => groupTags(categories || [], knownTags), [categories, knownTags])
  const target = nodes?.find((node) => node.id === selectedId) ?? null
  const editorOpen = creation !== null || selectedId !== null
  const titleFor = (node: WorkNode) => node.title.replace(/^《|》$/g, '')

  async function saved(id: string, title: string) {
    let notice = `「${title}」已保存。`
    if (creation) {
      setSearch('')
      ordering.reload()
      setJoiningCategory(true)
      try { await browser.addItem(id) }
      catch (reason) { notice = `「${title}」已保存。加入类别失败，${errorMessage(reason)}` }
      finally { setJoiningCategory(false) }
    }
    if (creation !== 'source') { setSelectedId(id); setCreation(null) }
    setMessage(notice)
    setError('')
    setRevision((value) => value + 1)
  }

  function retryLoad() { setError(''); setRevision((value) => value + 1) }

  function openEditor(id: string | null, mode: typeof creation = null) {
    setDirty(false); setSelectedId(id); setCreation(mode); setMessage('')
  }

  function closeEditor(open: boolean) {
    if (open || busy || (dirty && !window.confirm('资料尚未保存，确定放弃修改吗？'))) return
    setSelectedId(null); setCreation(null); setDirty(false)
  }

  function changeTagManager(open: boolean) {
    if (!open && (categorySaving || categoryDirty && !window.confirm('标签管理尚未保存，确定放弃并关闭吗？'))) return
    if (!open) setCategoryDirty(false)
    setManagingTags(open)
  }

  async function deleteWork() {
    if (!deleteTarget || busy) return
    const { id, title } = deleteTarget
    setDeleting(true); setDeleteError('')
    try {
      await adminRequest(`/cms/node?module=${collection}&action=delete`, { id })
      setNodes((current) => current?.filter((node) => node.id !== id) ?? null)
      setWorks((current) => current.filter((work) => work.id !== id))
      setSelectedId(null)
      setDirty(false); setDeleteTarget(null); setError('')
      browser.retry()
      setMessage(online ? '删除草稿已保存。' : `「${title}」已删除。`)
      setRevision((value) => value + 1)
    } catch (reason) { setDeleteError(errorMessage(reason)) }
    finally { setDeleting(false) }
  }

  const errorNotice = error ? <AdminNotice title={`无法读取${label}资料`} error><p>{error}</p><Button type="button" variant="outline" size="sm" className="mt-3" disabled={busy} onClick={retryLoad}>重试</Button></AdminNotice> : null
  const saveNotice = message ? <AdminNotice title="操作完成">{message}</AdminNotice> : null
  const editing = creation ? null : target
  const editor = <>
    <DialogHeader className="pr-7">
      <DialogTitle>{creation === 'source' ? collectLabel : creation ? createLabel : '编辑资料'}</DialogTitle>
      {target ? <DialogDescription className="wrap-anywhere">{titleFor(target)}</DialogDescription> : null}
    </DialogHeader>
    {saveNotice}{errorNotice}
    {creation === 'source' ? <WorkSourceLookup key={revision} collection={collection} configured={configured} saving={busy} autoTags={autoTags.checked} request={online ? adminRequest : undefined}
      onSaved={saved} onSaving={setSaving} onSettings={onSettings} />
      : creation === 'custom' || target ? <CustomContentEditor collection={collection} key={target?.id ?? 'new'} target={target}
      poster={target ? posters.get(target.id) ?? null : null} tagGroups={tagGroups}
      categoryBrowser={browser}
      onDirty={setDirty} onSaved={saved} onSaving={setSaving}
      onDelete={() => { setDeleteError(''); setDeleteTarget(target) }} />
      : !error ? <Skeleton className="h-40 rounded-xl" aria-label="正在读取资料" aria-busy="true" /> : null}
  </>

  return <>
    {!editorOpen ? <>{saveNotice}{errorNotice}</> : null}
    <div className="admin-films-workspace">
      <section className="admin-film-library" aria-labelledby="admin-film-list-heading">
        <AdminLibraryHeading id="admin-film-list-heading" title={`我的${label}`} count={browser.categories?.length ?? 0}
          autoTags={autoTags} disabled={busy || categorySaving} />
        <ResourceCategoryManager browser={browser} unit={unit} items={categoryItems}
          disabled={busy || !nodes || categorySaving} onDirty={setFolderDirty} onBrowse={() => setSearch('')}>
          <Button variant="outline" size="touch" disabled={busy || !categories || !nodes} onClick={() => changeTagManager(true)}><TagsIcon data-icon="inline-start" />标签管理</Button>
        </ResourceCategoryManager>
      </section>
      <section className="admin-resource-panel" aria-label={`${label}管理`}>
        {nodes ? <>
          <div className="admin-album-heading"><h2>{browser.title}</h2><span>{visible.length} {unit}</span></div>
          <div className="flex flex-wrap items-center gap-3">
            <AdminResourceSearch label={workSearchLabel(titleField)} value={search} onChange={setSearch} />
            {browser.category ? <CategoryItemOrderButton browser={browser} items={categoryItems} disabled={busy || categorySaving} />
              : !browser.isUncategorized && <ResourceOrderButton ordering={ordering} categories={browser.categories} scope={collection} label="全部排序"
                items={(nodes ?? []).map(({ id, title }) => ({ id, title, cover: coverFor(id) }))} disabled={busy || categorySaving} />}
            {!browser.isUncategorized ? <div className="admin-resource-actions ml-auto flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="outline" size="touch" disabled={busy} onClick={() => openEditor(null, 'custom')}>
                <PlusIcon data-icon="inline-start" /><AdminActionLabel short="自建">{createLabel}</AdminActionLabel>
              </Button>
              <Button type="button" variant="outline" size="touch" disabled={busy} onClick={() => openEditor(null, 'source')}>
                <PlusIcon data-icon="inline-start" /><AdminActionLabel short="收录">{collectLabel}</AdminActionLabel>
              </Button>
            </div> : null}
          </div>
          <AdminResourceList key={JSON.stringify([browser.selectedId, query])} label={`${label}列表`}>
            <AdminResourceGrid layout={collection} items={visible} uncategorized={browser.isUncategorized} title={titleFor} tagCategories={tagGroups}
              cover={(node) => {
                const src = coverFor(node.id)
                return <AdminImage key={src} src={src} alt="" fallbackIcon={Icon} />
              }}
              detail={(node) => {
                const linked = isFilm ? activeFilmProvider(node) : node.catalogSource?.provider
                return linked ? sourceNames[linked] : '自建'
              }}
              onEdit={(node) => openEditor(node.id)} disabled={busy} icon={Icon} unit={unit}
              empty={query ? `没有匹配的${itemName}` : browser.isUncategorized ? `没有${browser.uncategorizedLabel}`
                : browser.category ? `这个类别还没有${itemName}` : `还没有${label}资料`} />
          </AdminResourceList>
        </> : !error ? <Skeleton className="aspect-3/2 rounded-xl" /> : null}
      </section>
    </div>
    <Dialog open={editorOpen} onOpenChange={closeEditor}>
      <DialogContent className={editing ? 'admin-resource-editor-dialog sm:max-w-4xl' : 'max-h-[90dvh] overflow-y-auto sm:max-w-4xl'} showCloseButton={!busy}>
        {editing ? <ResourceEditorPager items={visible} itemId={editing.id} label={itemName} unit={unit} disabled={busy}
          onBeforeNavigate={() => !dirty || window.confirm('资料尚未保存，确定放弃修改并切换吗？')} onNavigate={openEditor}>
          {editor}
        </ResourceEditorPager> : editor}
        <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null) }}>
          <DialogContent showCloseButton={false}>
            <DialogHeader><DialogTitle>删除资料</DialogTitle><DialogDescription>{online ? '合并删除草稿后，将删除这项资料、正文和仅此作品使用的本地封面。' : `将删除「${deleteTarget ? titleFor(deleteTarget) : ''}」的资料、正文和仅此作品使用的本地封面。删除后无法撤销。`}</DialogDescription></DialogHeader>
            {dirty ? <p className="admin-help">尚未保存的修改也会一起放弃。</p> : null}
            {deleteError ? <AdminNotice title="删除未完成" error>{deleteError}</AdminNotice> : null}
            <DialogFooter>
              <Button type="button" variant="outline" size="touch" disabled={deleting} onClick={() => setDeleteTarget(null)}>不删了</Button>
              <Button type="button" variant="destructive" size="touch" disabled={busy} onClick={() => void deleteWork()}>
                {deleting ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}{deleting ? '正在删除' : '确认删除'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
    <Dialog open={managingTags} onOpenChange={changeTagManager}><DialogContent className="admin-tag-dialog sm:max-w-none"><DialogHeader><DialogTitle>标签管理</DialogTitle></DialogHeader>{managingTags && catalog ? <TagCategoryManager module={collection} catalog={catalog} tags={knownTags} onDirty={setCategoryDirty} onSaving={setCategorySaving} onSaved={(value) => { setCatalog(value); setCategoryDirty(false); setManagingTags(false); setNodes(null); setWorks([]); browser.retry(); setRevision((current) => current + 1); setMessage('标签管理已保存，分类和自定义标签已同步更新。') }} /> : null}</DialogContent></Dialog>
  </>
}
