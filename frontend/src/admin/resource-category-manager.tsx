/** 编辑和排列逻辑类别、成员、封面及密码组。 */

import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { LoaderCircleIcon, LockKeyholeIcon, PlusIcon, SearchIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { automaticCategoryCover, categoryResourceCover, formatCategoryCount, type CategoryResource, type ResourceCategory, type ResourceCategoryScope } from '@/lib/resource-categories'
import { orderByCategories } from '@/lib/resource-order'
import { matchesAnySearch } from '@/lib/search'
import { AdminNotice } from './admin-ui'
import { AdminError, errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { CategoryCoverEditor, type CoverUpdate } from './category-cover-editor'
import { MarkdownEditor } from './markdown-editor'
import { AdminCategoryList } from './resource-browser'
import { OrderButton } from './resource-order'
import type { CategoryResponse, useResourceCategories } from './use-resource-categories'
import { loadKeyring } from './unlock'

type ResourceItem = CategoryResource & { title: string; detail?: string }

export function CategoryItemOrderButton({ browser, items, disabled }: {
  browser: ReturnType<typeof useResourceCategories>; items: ResourceItem[]; disabled?: boolean
}) {
  const { request: adminRequest } = useCollectionBackend()
  const { category, members } = browser
  if (!category || !members) return null
  const endpoint = `/catalog/resource-category-item-order?${new URLSearchParams({ scope: browser.scope, id: category.id })}`
  return <OrderButton key={category.id} label="内部排序" items={items.filter(({ id }) => members.has(id))} mobileIcon
    previous={category.itemOrder ?? []} disabled={disabled} onReload={browser.reload}
    onSave={async (previous, order) => {
      const result = await adminRequest<{ category: ResourceCategory }>(endpoint, { previous, order })
      browser.update(result.category)
    }} />
}

export function ResourceCategoryManager({ browser, unit, items, resources = items, total = resources.length, disabled, onDirty, onBrowse, children }: {
  browser: ReturnType<typeof useResourceCategories>; unit: string; items: readonly ResourceItem[]; total?: number
  resources?: readonly { id: string }[]
  disabled?: boolean; onDirty: (dirty: boolean) => void; onBrowse?: () => void; children?: ReactNode
}) {
  const { request: adminRequest, cover: categoryCover } = useCollectionBackend()
  const [dialog, setDialog] = useState<'new' | ResourceCategory | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [sorting, setSorting] = useState(false)
  const available = new Set(items.map(({ id }) => id))
  const uncategorizedCount = browser.categories ? resources.filter(({ id }) => browser.isUncategorizedItem(id)).length : null
  const rows = (browser.categories ?? []).map(({ id, title, items, group }) => ({
    id, title, locked: Boolean(group), count: items.filter((member) => available.has(member)).length,
  }))
  useEffect(() => { onDirty(dirty || saving || sorting) }, [onDirty, dirty, saving, sorting])
  useEffect(() => () => onDirty(false), [onDirty])

  function close() {
    if (saving || (dirty && !window.confirm('修改尚未保存，确定放弃吗？'))) return
    setDialog(null)
    setDirty(false)
  }

  async function reorder(previous: string[], order: string[]) {
    const { categories } = await adminRequest<CategoryResponse>(`/catalog/resource-categories/order?scope=${browser.scope}`, { previous, order })
    browser.replace(categories)
  }

  function select(id: string | null) {
    browser.select(id)
    onBrowse?.()
  }

  return <>
    <Button type="button" variant="outline" size="touch" disabled={disabled || !browser.categories} onClick={() => setDialog('new')}>
      <PlusIcon data-icon="inline-start" />新建类别
    </Button>
    {children}
    <OrderButton label="类别排序"
      items={(browser.categories ?? []).map((category) => ({
        id: category.id,
        title: category.title,
        cover: category.cover ? categoryCover(category.cover) : categoryResourceCover(category, items),
      }))}
      previous={browser.categories?.map((category) => category.id) ?? null}
      loadError={browser.error} onReload={browser.reload} onSave={reorder} onSaving={setSorting} disabled={disabled} />
    <AdminCategoryList allLabel={browser.allLabel} total={total} uncategorizedLabel={browser.uncategorizedLabel}
      uncategorizedCount={uncategorizedCount} unit={unit} rows={rows}
      selectedId={browser.selectedId} disabled={disabled} onSelect={select}
      onEdit={(id) => {
        const category = browser.categories?.find((item) => item.id === id)
        setDialog(category ?? null)
      }}
      status={browser.error ? <AdminNotice title="无法读取类别" error>
        <p>{browser.error}</p>
        <Button type="button" variant="outline" size="sm" onClick={browser.retry}>重新读取</Button>
      </AdminNotice> : !browser.categories ? <Skeleton className="h-14 rounded-xl" aria-label="正在读取类别" aria-busy="true" /> : null} />
    <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!saving}>
        <DialogHeader className="pr-7">
          <DialogTitle>{dialog === 'new' ? '新建类别' : '编辑类别'}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{dialog === 'new' ? '同一资源可加入多个类别。' : dialog?.title}</DialogDescription>
        </DialogHeader>
        {dialog ? <CategoryEditor key={dialog === 'new' ? 'new' : dialog.id} category={dialog === 'new' ? null : dialog}
          scope={browser.scope} endpoint={browser.endpoint} categories={browser.categories ?? []} items={items}
          isUncategorizedItem={browser.isUncategorizedItem} saving={saving} onSaving={setSaving} onDirty={setDirty} onCancel={close}
          onConflict={browser.retry} onDone={(categories, id, closeDialog) => {
            const createdId = dialog === 'new' ? id : undefined
            const selectedId = browser.category?.id
            browser.replace(categories, createdId)
            if (createdId || (selectedId && !categories.some(({ id }) => id === selectedId))) onBrowse?.()
            if (closeDialog) { setDirty(false); setDialog(null) }
            else setDialog(categories.find((category) => category.id === id) ?? null)
          }} /> : null}
        </DialogContent>
    </Dialog>
  </>
}

type CategoryData = Partial<Pick<ResourceCategory, 'title' | 'content' | 'items'>> & { group?: string | null }
const categoryTabs = [
  ['name', '名称'], ['text', '文本'], ['cover', '封面'], ['resources', '资源'], ['protection', '加密'],
] as const
type CategoryTab = typeof categoryTabs[number][0]
type CategorySection = Exclude<CategoryTab, 'cover'>

const publicCategory = '/'

function CategoryProtectionFields({ group, overlap, saving, onChange }: {
  group: string | null; overlap: number; saving: boolean; onChange: (group: string | null) => void
}) {
  const { online, passwordGroups } = useCollectionBackend()
  const [choices, setChoices] = useState<{ value: string; label: string }[] | null>(null)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const id = useId()
  const query = useDeferredValue(search.trim().toLowerCase())
  useEffect(() => {
    const controller = new AbortController()
    if (online) return
    loadKeyring(controller.signal).then(({ keyring }) => {
      if (!controller.signal.aborted) setChoices(Object.entries(keyring?.groups ?? {}).map(([value, group]) => ({ value, label: group.name })))
    }).catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)) })
    return () => controller.abort()
  }, [online])
  const groups = online ? [...(passwordGroups ?? [])].map(([value, label]) => ({ value, label })) : choices
  const options = [{ value: publicCategory, label: '公开' }, ...(groups ?? [])]
  const visible = options.filter(({ label }) => !query || matchesAnySearch([label], query))
  return <FieldSet className="gap-2">
    <FieldLegend variant="label">类别访问</FieldLegend>
    <InputGroup className="h-11">
      <InputGroupInput aria-label="搜索密码组" placeholder="搜索密码组" title="支持中文、拼音全拼和拼音首字母" value={search}
        disabled={saving || !groups} onChange={(event) => setSearch(event.target.value)} />
      <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
    </InputGroup>
    {!groups ? <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />正在读取密码组
    </p> : visible.length ? <RadioGroup value={group ?? publicCategory} disabled={saving} className="flex flex-wrap items-center gap-x-5 gap-y-1"
      onValueChange={(value) => onChange(value === publicCategory ? null : value)}>
      {visible.map(({ value, label }, index) => <div key={value} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-1">
        <RadioGroupItem id={`${id}-access-${index}`} value={value}
          className="cursor-pointer data-checked:border-primary data-checked:bg-transparent [&>span>span]:bg-primary" />
        <FieldLabel htmlFor={`${id}-access-${index}`} className="cursor-pointer wrap-anywhere">{label}</FieldLabel>
      </div>)}
    </RadioGroup> : <p className="text-sm text-muted-foreground">没有找到匹配的密码组。</p>}
    {error ? <p className="text-sm text-destructive" role="alert">{error}</p>
      : !online && groups && !groups.length ? <p className="text-sm text-muted-foreground">可在「加密设置」中创建内容密码组。</p> : null}
    {group ? <CategoryProtectionNotice overlap={overlap} /> : null}
  </FieldSet>
}

function CategoryProtectionNotice({ overlap }: { overlap: number }) {
  return <div className="flex gap-2 rounded-lg bg-muted p-3 text-sm text-muted-foreground" role="status">
    <LockKeyholeIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <div>观看端解锁后显示此类别。
      <p>{overlap ? `其中 ${overlap} 项也属于公开类别，在观看端只显示于加密类别。` : '加密资源只显示于加密类别。'}它们会从「全部」、公开搜索和「我的收藏」中移出。</p>
    </div>
  </div>
}

function CategoryEditor({ category, scope, endpoint, categories, items, isUncategorizedItem, saving, onSaving, onDirty, onCancel, onConflict, onDone }: {
  category: ResourceCategory | null; scope: ResourceCategoryScope; endpoint: string; categories: readonly ResourceCategory[]; items: readonly ResourceItem[]; saving: boolean
  isUncategorizedItem: (id: string) => boolean
  onSaving: (saving: boolean) => void; onDirty: (dirty: boolean) => void; onCancel: () => void
  onConflict: () => void; onDone: (categories: ResourceCategory[], id: string, close: boolean) => void
}) {
  const { request: adminRequest } = useCollectionBackend()
  const titleId = useId()
  const contentId = useId()
  const creationId = useRef<string | null>(null)
  const [activeTab, setActiveTab] = useState<CategoryTab>('name')
  const [title, setTitle] = useState(category?.title ?? '')
  const [content, setContent] = useState(category?.content ?? '')
  const [coverDirty, setCoverDirty] = useState(false)
  const [group, setGroup] = useState(category?.group ?? null)
  const [initialSelection] = useState(() => new Set(category?.items))
  const [selected, setSelected] = useState(initialSelection)
  const [search, setSearch] = useState('')
  const [error, setError] = useState<{ section: CategorySection; message: string } | null>(null)
  const query = useDeferredValue(search.trim().toLowerCase())
  const { categorized, uncategorized } = useMemo(() => {
    const matches = items.filter(({ title, detail }) => !query || matchesAnySearch([title, detail], query))
    const members: ResourceItem[] = []
    const otherCategories: ResourceItem[] = []
    const unassigned: ResourceItem[] = []
    for (const item of orderByCategories(matches, categories)) {
      if (initialSelection.has(item.id)) members.push(item)
      else if (isUncategorizedItem(item.id)) unassigned.push(item)
      else otherCategories.push(item)
    }
    return {
      categorized: [...members, ...otherCategories],
      uncategorized: unassigned,
    }
  }, [items, query, initialSelection, categories, isUncategorizedItem])
  const selectedIds = items.filter(({ id }) => selected.has(id)).map(({ id }) => id)
  const contentDirty = content !== (category?.content ?? '')
  const nameDirty = title.trim() !== (category?.title ?? '')
  const protectionDirty = group !== (category?.group ?? null)
  const resourcesDirty = selected.size !== (category?.items.length ?? 0) || category?.items.some((id) => !selected.has(id)) === true
  const dirty = nameDirty || contentDirty || coverDirty || resourcesDirty || protectionDirty
  const publicMembers = new Set(categories.filter((entry) => !entry.group && entry.id !== category?.id).flatMap((entry) => entry.items))
  const overlap = (members: readonly string[]) => members.filter((id) => publicMembers.has(id)).length
  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function persist(data: CategoryData | null, close: boolean, update?: CoverUpdate) {
    const id = category?.id ?? (creationId.current ??= crypto.randomUUID().replaceAll('-', ''))
    try {
      const { categories } = await adminRequest<Partial<CategoryResponse>>(endpoint, { id, previous: category, data, ...update })
      if (!categories) throw new Error('暂时无法读取保存后的类别，请重新打开编辑窗口')
      onDone(categories, id, close)
    } catch (reason) {
      if (reason instanceof AdminError && reason.status === 409) onConflict()
      throw reason
    }
  }

  async function submit(section: CategorySection, data: CategoryData | null, close = false) {
    if (saving) return
    onSaving(true)
    setError(null)
    try { await persist(data, close) }
    catch (reason) { setError({ section, message: errorMessage(reason) }) }
    finally { onSaving(false) }
  }

  const renderResource = ({ id, title, detail, cover }: ResourceItem) => (
    <label key={id} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted">
      <input type="checkbox" checked={selected.has(id)} onChange={() => toggle(id)} className="size-4 shrink-0 accent-primary" />
      {scope === 'photos' && cover ? <img src={cover} alt="" width={56} height={42} loading="lazy" decoding="async" className="aspect-4/3 w-14 shrink-0 object-cover" /> : null}
      <span className="min-w-0 wrap-anywhere">{title}{detail ? <small className="block text-muted-foreground">{detail}</small> : null}</span>
    </label>
  )

  const resourceFields = <FieldSet disabled={saving}>
    <FieldLegend variant="label">类别资源</FieldLegend>
    {items.length ? <>
      <InputGroup className="h-11">
        <InputGroupInput aria-label="搜索资源" placeholder="搜索资源" title="支持中文、拼音全拼和拼音首字母" value={search} onChange={(event) => setSearch(event.target.value)} />
        <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
      </InputGroup>
      <p role="status" className="text-xs text-muted-foreground">已选 {formatCategoryCount(scope, selectedIds.length)}</p>
      {categorized.length || uncategorized.length ? <div className="admin-dialog-scroll max-h-56 rounded-lg border border-border [overflow-anchor:none]" role="region" aria-label="类别资源列表" tabIndex={0}>
        {categorized.map(renderResource)}
        {uncategorized.length ? <FieldSet className="min-w-0 gap-0">
          <FieldLegend variant="label" className="px-3 pt-2">
            <small className="text-xs font-normal text-muted-foreground">未分类</small>
          </FieldLegend>
          {uncategorized.map(renderResource)}
        </FieldSet> : null}
      </div> : <p className="text-sm text-muted-foreground">没有找到匹配的资源。</p>}
    </> : <p className="text-sm text-muted-foreground">这个模块还没有可加入类别的资源。</p>}
  </FieldSet>

  const textField = <Field>
    <FieldLabel htmlFor={contentId}>自定义文本</FieldLabel>
    {category ? <MarkdownEditor id={contentId} className="admin-category-markdown" value={content} disabled={saving}
      onChange={(event) => setContent(event.target.value)} />
      : <Textarea id={contentId} rows={5} value={content} disabled={saving} onChange={(event) => setContent(event.target.value)} />}
  </Field>

  const nameForm = <form className="admin-create-album" onSubmit={(event) => {
    event.preventDefault()
    const name = title.trim()
    if (name && nameDirty) void submit('name', category ? { title: name }
      : { title: name, items: selectedIds, ...(contentDirty ? { content } : {}), ...(group ? { group } : {}) }, !category)
  }}>
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={titleId}>类别名称</FieldLabel>
        <Input id={titleId} autoFocus maxLength={100} value={title} required disabled={saving}
          placeholder="例如：旅行随记" onChange={(event) => setTitle(event.target.value)} />
      </Field>
      {!category ? <>{textField}{resourceFields}<CategoryProtectionFields group={group} overlap={overlap(selectedIds)} saving={saving} onChange={setGroup} /></> : null}
    </FieldGroup>
    {error?.section === 'name' ? <AdminNotice title="类别操作未完成" error>{error.message}</AdminNotice> : null}
    <DialogFooter className="flex-row flex-wrap justify-end">
      <Button type="submit" size="touch" disabled={saving || !title.trim() || !nameDirty}>
        {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}
        {category ? '保存名称' : '保存类别'}
      </Button>
      <Button type="button" variant="outline" size="touch" disabled={saving} onClick={onCancel}>取消</Button>
      {category ? <Button type="button" variant="destructive-link" size="touch" disabled={saving}
        onClick={() => {
          if (window.confirm(category.group ? `删除加密类别「${category.title}」？仅由此类别保护的资源将公开。`
            : `删除类别「${category.title}」？`)) void submit('name', null, true)
        }}>删除类别</Button> : null}
    </DialogFooter>
  </form>

  if (!category) return nameForm

  const members = new Set(category.items)
  return <Tabs value={activeTab} onValueChange={(value) => {
    const next = categoryTabs.find(([id]) => id === value)?.[0]
    if (next && !saving) setActiveTab(next)
  }}>
    <TabsList variant="line" aria-label="类别设置">
      {categoryTabs.map(([id, label]) => <TabsTrigger key={id} value={id} className="px-3" disabled={saving}>{label}</TabsTrigger>)}
    </TabsList>
    <TabsContent value="name" keepMounted className="pt-3">{nameForm}</TabsContent>
    <TabsContent value="text" keepMounted className="pt-3">
      <form className="admin-create-album" onSubmit={(event) => {
        event.preventDefault()
        if (contentDirty) void submit('text', { content })
      }}>
        {textField}
        {error?.section === 'text' ? <AdminNotice title="文本保存未完成" error>{error.message}</AdminNotice> : null}
        <DialogFooter>
          <Button type="submit" size="touch" disabled={saving || !contentDirty}>
            {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}保存文本
          </Button>
          <Button type="button" variant="outline" size="touch" disabled={saving} onClick={onCancel}>取消</Button>
        </DialogFooter>
      </form>
    </TabsContent>
    <TabsContent value="cover" keepMounted className="pt-3">
      <CategoryCoverEditor title={category.title} items={items.filter(({ id }) => members.has(id))}
        coverItemId={category.coverItemId} coverPosition={category.coverPosition} customCover={category.cover ? category.coverPreview ?? category.cover : null}
        defaultCover={automaticCategoryCover(members, items, category.itemOrder)}
        saving={saving} onSaving={onSaving} onDirty={setCoverDirty} onCancel={onCancel} onSave={(update) => persist({}, false, update)} />
    </TabsContent>
    <TabsContent value="resources" keepMounted className="pt-3">
      <form className="flex min-w-0 flex-col gap-5" onSubmit={(event) => {
        event.preventDefault()
        if (resourcesDirty) void submit('resources', { items: selectedIds }, !nameDirty && !contentDirty && !coverDirty && !protectionDirty)
      }}>
        {resourceFields}
        {category.group ? <CategoryProtectionNotice overlap={overlap(selectedIds)} /> : null}
        {error?.section === 'resources' ? <AdminNotice title="类别操作未完成" error>{error.message}</AdminNotice> : null}
        <DialogFooter>
          <Button type="submit" size="touch" disabled={saving || !resourcesDirty}>
            {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}保存资源
          </Button>
          <Button type="button" variant="outline" size="touch" disabled={saving} onClick={onCancel}>取消</Button>
        </DialogFooter>
      </form>
    </TabsContent>
    <TabsContent value="protection" className="pt-3">
      <form className="flex flex-col gap-5" onSubmit={(event) => {
        event.preventDefault()
        if (!protectionDirty || (!group && !window.confirm('取消加密后，仅由此类别保护的资源将公开。确定继续吗？'))) return
        void submit('protection', { group }, !nameDirty && !contentDirty && !coverDirty && !resourcesDirty)
      }}>
        <FieldGroup><CategoryProtectionFields group={group} overlap={overlap(category.items)} saving={saving}
          onChange={setGroup} /></FieldGroup>
        {error?.section === 'protection' ? <AdminNotice title="加密设置保存未完成" error>{error.message}</AdminNotice> : null}
        <DialogFooter><Button type="submit" size="touch" disabled={saving || !protectionDirty}>
          {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}保存加密设置
        </Button></DialogFooter>
      </form>
    </TabsContent>
  </Tabs>
}
