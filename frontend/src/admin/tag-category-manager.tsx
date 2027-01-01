/** 管理整个栏目的标签分类、顺序与整理规则。 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Collapsible } from '@base-ui/react/collapsible'
import { ChevronRightIcon, LoaderCircleIcon, PlusIcon, RotateCcwIcon, SaveIcon } from 'lucide-react'
import { SortableList } from '@/components/sortable-list'
import { SortableTags } from '@/components/sortable-tags'
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { otherTagCategory, transformCustomTags, type TagCatalog, type TagCategory, type TagChange } from '@/lib/tag-categories'
import type { SortControl } from '@/lib/utils'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminNotice } from './admin-ui'
import { CustomTagOption } from './custom-tag-option'
import { TagActionMenu } from './tag-action-menu'
import { orderTagNames, type TagOrganization } from './tag-organization'

type DraftCategory = { id: string; value: TagCategory }
type UndoEdit = { message: string; draft: DraftCategory[]; tagOrder: string[]; changes: TagChange[] }
type CatalogDraft = TagCatalog & { changes: TagChange[] }

function reorderVisible<T>(all: T[], ordered: T[]) {
  const visible = new Set(ordered)
  let index = 0
  return all.map((item) => visible.has(item) ? ordered[index++] : item)
}

export function TagCategoryManager({ catalog, tags, module = 'videos', saveCatalog, onSaved, onDirty, onSaving }: {
  catalog: TagCatalog; tags: string[]
  onSaved: (value: TagCatalog, changes: TagChange[]) => void
  module?: string
  saveCatalog?: (draft: CatalogDraft) => Promise<TagCatalog>
  onDirty: (value: boolean) => void; onSaving: (value: boolean) => void
}) {
  const { request: adminRequest } = useCollectionBackend()
  const [draft, setDraft] = useState<DraftCategory[]>(() => catalog.categories.filter((group) => group.name !== otherTagCategory)
    .map((value, index) => ({ id: `category-${index}`, value: { ...value, tags: [...new Set(value.tags)] } })))
  const sequence = useRef(draft.length)
  const workspace = useRef<HTMLDivElement>(null)
  const renameInput = useRef<HTMLInputElement>(null)
  const [tagOrder, setTagOrder] = useState(() => [...new Set([
    ...catalog.categories.filter((group) => group.name === otherTagCategory).flatMap((group) => group.tags),
    ...tags, ...catalog.categories.flatMap((group) => group.tags),
  ])])
  const [baseline] = useState(() => JSON.stringify([draft, tagOrder]))
  const [initialDraft] = useState(() => draft)
  const [previousCategories] = useState(() => catalog.categories)
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [changes, setChanges] = useState<TagChange[]>([])
  const baselineMembership = useMemo(() => {
    const memberships = new Map<string, Set<string>>()
    for (const { id, value } of initialDraft) {
      for (const tag of value.tags) {
        const groups = memberships.get(tag) ?? new Set<string>()
        groups.add(id)
        memberships.set(tag, groups)
      }
    }
    for (const change of changes) {
      if (change.newName === null) {
        memberships.delete(change.oldName)
        continue
      }
      const groups = memberships.get(change.oldName)
      if (!groups) continue
      memberships.set(change.newName, groups)
      memberships.delete(change.oldName)
    }
    return memberships
  }, [initialDraft, changes])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [undoEdit, setUndoEdit] = useState<UndoEdit | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DraftCategory | null>(null)
  const atBaseline = JSON.stringify([draft, tagOrder]) === baseline
  const dirty = !atBaseline || changes.length > 0
  if (undoEdit && atBaseline) setUndoEdit(null)
  const others = useMemo(() => {
    const assigned = new Set(draft.flatMap((group) => group.value.tags))
    return tagOrder.filter((tag) => !assigned.has(tag))
  }, [draft, tagOrder])

  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  function expand(id: string, open: boolean) {
    setExpanded((current) => { const next = new Set(current); if (open) next.add(id); else next.delete(id); return next })
  }

  function startRename(group: DraftCategory) {
    flushSync(() => setRenaming({ id: group.id, name: group.value.name }))
    renameInput.current?.focus({ preventScroll: true })
  }

  function addCategory() {
    const id = `category-${sequence.current++}`
    flushSync(() => {
      setUndoEdit(null)
      setDraft((current) => [{ id, value: { name: '', tags: [] } }, ...current])
      expand(id, true)
      setRenaming({ id, name: '' })
      setError('')
    })
    workspace.current?.scrollTo({ top: 0, behavior: 'instant' })
    renameInput.current?.focus({ preventScroll: true })
  }

  function rememberUndo(message: string) {
    setUndoEdit({ message, draft, tagOrder, changes })
  }

  function undoLastEdit() {
    if (!undoEdit || pending) return
    setDraft(undoEdit.draft)
    setTagOrder(undoEdit.tagOrder)
    setChanges(undoEdit.changes)
    setUndoEdit(null); setError(''); setRenaming(null)
  }

  function deleteCategory(group: DraftCategory, deleteTags = false) {
    const name = group.value.name || '未命名分类'
    const groups = [...new Set(group.value.tags)]
    if (!deleteTags || !groups.length) {
      rememberUndo(`已删除分类「${name}」`)
      setDraft((current) => current.filter((item) => item.id !== group.id))
    } else {
      rememberUndo(`已删除分类「${name}」和其下 ${groups.length} 个标签`)
      const removed = new Set(groups)
      setTagOrder((current) => current.filter((tag) => !removed.has(tag)))
      setDraft((current) => current.filter((item) => item.id !== group.id).map((item) => ({
        ...item, value: { ...item.value, tags: item.value.tags.filter((tag) => !removed.has(tag)) },
      })))
      setChanges((current) => [...current, ...groups.map((tag) => ({ oldName: tag, newName: null }))])
    }
    setDeleteTarget(null)
  }

  function changeTag(original: string, name: string | null) {
    if (!tagOrder.includes(original)) return
    if (name !== original) {
      if (name === null) rememberUndo(`已删除标签「${original}」`)
      else setUndoEdit(null)
      const change = { oldName: original, newName: name }
      setTagOrder((current) => transformCustomTags(current, [change]))
      setDraft((current) => current.map((group) => ({ ...group, value: { ...group.value, tags: transformCustomTags(group.value.tags, [change]) } })))
      setChanges((current) => [...current, change])
      setError('')
    }
  }

  function assignTags(id: string, values: string[]) {
    const members = new Set(values)
    const removed = draft.find((group) => group.id === id)?.value.tags.filter((tag) => !members.has(tag)) ?? []
    const movedOut = removed.filter((tag) => baselineMembership.has(tag))
    if (movedOut.length) rememberUndo(`已将「${movedOut.join('、')}」移入“其它”`)
    setDraft((current) => current.map((group) => {
      const existing = group.value.tags
      const tags = group.id === id ? [
        ...existing.filter((tag) => members.has(tag)),
        ...values.filter((tag) => !existing.includes(tag)),
      ] : existing.filter((tag) => !members.has(tag))
      return { ...group, value: { ...group.value, tags } }
    }))
  }

  function reorderOther(values: string[]) {
    setUndoEdit(null)
    setTagOrder((current) => reorderVisible(current, values))
  }

  function reorderCategoryTags(id: string, ordered: string[]) {
    setDraft((current) => current.map((entry) => entry.id === id
      ? { ...entry, value: { ...entry.value, tags: reorderVisible(entry.value.tags, ordered) } } : entry))
  }

  function organizeTags(group: DraftCategory | undefined, mode: TagOrganization) {
    const current = group ? group.value.tags : others
    if (pending || current.length < 2) return
    const ordered = orderTagNames(current, mode)
    expand(group?.id ?? 'other', true)
    if (ordered.every((tag, index) => tag === current[index])) return

    const name = group ? (group.value.name || '未命名分类') : otherTagCategory
    rememberUndo('已整理「' + name + '」标签')
    if (group) reorderCategoryTags(group.id, ordered)
    else setTagOrder((current) => reorderVisible(current, ordered))
  }

  async function save() {
    if (pending) return
    const categories = draft.map((group) => ({ ...group.value, name: group.value.name.trim() }))
    if (categories.some((group) => !group.name || group.name.length > 40 || group.name === otherTagCategory)) {
      setError('分类名称请填写 1–40 字；“其它”由系统自动归类。')
      return
    }
    if (new Set(categories.map((group) => group.name.toLocaleLowerCase())).size !== categories.length) {
      setError('分类名称不能重复，请修改后保存。')
      return
    }
    if (others.length) categories.push({ name: otherTagCategory, tags: others })
    setPending(true); onSaving(true); setError('')
    try {
      const draft = { categories, changes }
      const value = await (saveCatalog ? saveCatalog(draft) : adminRequest<TagCatalog>(`/cms/tag_catalog?${new URLSearchParams({ module })}`, {
          ...draft, previousCategories,
        }))
      onSaved(value, changes)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(false); onSaving(false) }
  }

  function categoryActions(group: DraftCategory, sort: SortControl) {
    const editing = renaming?.id === group.id
    return <TagActionMenu label={`分类「${group.value.name || '未命名分类'}」`} sort={sort} size="icon-sm" disabled={pending}
      edit={editing ? { onClick: () => setRenaming(null), focus: renameInput } : { onClick: () => startRename(group) }}
      organize={{ disabled: group.value.tags.length < 2, onSelect: (mode) => organizeTags(group, mode) }}
      onDelete={() => setDeleteTarget(group)} />
  }

  function categoryContent(group: DraftCategory, actions: ReactNode) {
    const name = group.value.name || '未命名分类'
    const editing = renaming?.id === group.id
    const groupTags = group.value.tags
    const choices = [...groupTags, ...others]
    const assigned = new Set(groupTags)
    return <Collapsible.Root open={expanded.has(group.id)} onOpenChange={(open) => expand(group.id, open)} className="admin-tag-category-section">
      <div className="admin-tag-category-heading">
        <div className="admin-tag-category-bar">
          <Collapsible.Trigger disabled={pending} aria-label={`${expanded.has(group.id) ? '收起' : '展开'}${name}`} render={<Button type="button" variant="ghost" size="icon-sm" />}><ChevronRightIcon className="admin-tag-chevron" /></Collapsible.Trigger>
          {editing ? <Input ref={renameInput} className="admin-tag-category-name" aria-label={`分类名称：${name}`} value={group.value.name} maxLength={40} disabled={pending} placeholder="填写分类名称" enterKeyHint="done"
            onFocus={(event) => { const input = event.currentTarget; input.setSelectionRange(input.value.length, input.value.length) }}
            onChange={(event) => { const value = event.target.value; setUndoEdit(null); setDraft((current) => current.map((item) => item.id === group.id ? { ...item, value: { ...item.value, name: value } } : item)) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') { event.preventDefault(); setRenaming(null) }
              if (event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation()
                setDraft((current) => current.map((item) => item.id === group.id ? { ...item, value: { ...item.value, name: renaming.name } } : item))
                setRenaming(null)
              }
            }} /> : <Collapsible.Trigger disabled={pending} data-sort-press={true} className="admin-tag-category-label" render={<Button type="button" variant="ghost" />}><span>{name}</span></Collapsible.Trigger>}
          <small>{groupTags.length}</small>
        </div>
        {actions}
      </div>
      <Collapsible.Panel className="admin-tag-category-panel">
        <SortableTags tags={choices} disabled={pending} className="film-tag-filter-options admin-tag-options" label={`${name}标签`}
          group={(tag) => assigned.has(tag) ? 'assigned' : 'other'} onReorder={(values) => {
            reorderOther(values.filter((tag) => !assigned.has(tag)))
            reorderCategoryTags(group.id, values.filter((tag) => assigned.has(tag)))
          }} renderTag={(tag, sort) => <CustomTagOption tag={tag} selected={assigned.has(tag)} onChange={changeTag} disabled={pending} sort={sort}
            onToggle={() => assignTags(group.id, assigned.has(tag) ? groupTags.filter((value) => value !== tag) : [...groupTags, tag])} />} />
      </Collapsible.Panel>
    </Collapsible.Root>
  }

  const deleteTagCount = deleteTarget ? new Set(deleteTarget.value.tags).size : 0

  return <>
    <form className="admin-tag-planner" onSubmit={(event) => { event.preventDefault(); void save() }}>
    <div className="admin-tag-order-toolbar">
      <Button type="button" variant="outline" disabled={pending} onClick={addCategory}><PlusIcon data-icon="inline-start" />新建分类</Button>
    </div>
    <p className="admin-help admin-tag-order-hint">{!saveCatalog ? '分组和排序应用到本栏目所有公开类别及已解密的加密类别。标签改名或删除会更新整个栏目，加密标签不会发布到公开站点。' : null}在「更多」菜单中点「排序」可多选，按住拖动同组的已选项可一起移动。</p>
    <div className="admin-tag-planner-workspace" ref={workspace}>
      <SortableList items={draft} itemId={(group) => group.id} itemLabel={(group) => `${group.value.name || '未命名分类'}分类`} label="分类顺序" disabled={pending} dragOnPress renderSortControl={categoryActions}
        onReorder={(items) => { setUndoEdit(null); setDraft((current) => reorderVisible(current, items)) }} renderItem={categoryContent} />
      <Collapsible.Root open={expanded.has('other')} onOpenChange={(open) => expand('other', open)} className="admin-tag-category-section">
        <div className="admin-tag-category-heading"><Collapsible.Trigger disabled={pending} render={<Button type="button" variant="ghost" className="admin-tag-category-choice" />}><ChevronRightIcon className="admin-tag-chevron" /><span>{otherTagCategory}</span><small>{others.length}</small></Collapsible.Trigger><span className="admin-help">固定在最后</span>
          <TagActionMenu label="其它标签" size="icon-sm" disabled={pending}
            organize={{ disabled: others.length < 2, onSelect: (mode) => organizeTags(undefined, mode) }} />
        </div>
        <Collapsible.Panel className="admin-tag-category-panel"><SortableTags tags={others} disabled={pending} className="film-tag-filter-options admin-tag-options" label="其它标签" onReorder={reorderOther}
            renderTag={(tag, sort) => <CustomTagOption tag={tag} selected={false} onChange={changeTag} disabled={pending} sort={sort} />} /></Collapsible.Panel>
      </Collapsible.Root>
    </div>
    {error ? <AdminNotice title="标签管理尚未保存" error>{error}</AdminNotice> : null}
    {undoEdit ? <Alert className="admin-tag-undo" role="status" aria-live="polite" aria-atomic="true"><AlertDescription>{undoEdit.message}</AlertDescription><AlertAction><Button type="button" variant="ghost" size="sm" disabled={pending} onClick={undoLastEdit}><RotateCcwIcon data-icon="inline-start" />撤销</Button></AlertAction></Alert> : null}
    <div className="admin-tag-planner-footer">
      <Button type="submit" size="touch" disabled={pending || !dirty}>
        {pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
        {pending ? '正在保存' : '保存'}
      </Button>
      <DialogClose disabled={pending} render={<Button type="button" variant="outline" size="touch" />}>取消</DialogClose>
    </div>
    </form>
    <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>删除分类</DialogTitle>
          <DialogDescription>
            {deleteTarget ? deleteTagCount
              ? `分类「${deleteTarget.value.name || '未命名分类'}」下有 ${deleteTagCount} 个标签。是否同步删除这些标签？不删除时，它们会回到「其它」。`
              : `确定删除分类「${deleteTarget.value.name || '未命名分类'}」吗？` : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row flex-wrap justify-end">
          <DialogClose render={<Button type="button" variant="outline" size="touch" />}>取消</DialogClose>
          <Button type="button" variant="outline" size="touch" onClick={() => { if (deleteTarget) deleteCategory(deleteTarget) }}>
            {deleteTagCount ? '仅删除分类' : '删除分类'}
          </Button>
          {deleteTagCount ? <Button type="button" variant="destructive" size="touch"
            onClick={() => { if (deleteTarget) deleteCategory(deleteTarget, true) }}>同步删除标签</Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
