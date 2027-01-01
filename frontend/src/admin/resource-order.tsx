/** 加载并编辑类别和资源的顺序，提交时使用打开时的基线。 */

import { useState } from 'react'
import { ListOrderedIcon, LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { SortableList } from '@/components/sortable-list'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import type { ResourceCategory } from '@/lib/resource-categories'
import { orderByCategories, orderResources, type ResourceScope } from '@/lib/resource-order'
import { AdminIconButton, AdminImage, AdminNotice } from './admin-ui'
import { AdminError, errorMessage } from './api'
import type { useResourceOrders } from './use-resource-orders'

type OrderItem = { id: string; title: string; cover?: string | null; categoryItemId?: string }
type SortCategory = Pick<ResourceCategory, 'items' | 'itemOrder'>
type OrderButtonProps = {
  ordering: ReturnType<typeof useResourceOrders>
  scope: ResourceScope
  label: string
  items: OrderItem[]
  categories: readonly SortCategory[] | null
  visibleIds?: ReadonlySet<string>
  disabled?: boolean
}

export function ResourceOrderButton({ ordering, scope, label, items, categories, visibleIds, disabled }: OrderButtonProps) {
  return <OrderButton label={label} items={items} categories={categories ?? undefined} visibleIds={visibleIds} disabled={disabled} mobileIcon
    previous={ordering.orders ? ordering.orders[scope] ?? [] : null} loadError={ordering.loadError} onReload={ordering.reload}
    onSave={(previous, next) => ordering.save(scope, previous, next)} />
}

export function OrderButton({ label, items, categories, visibleIds, disabled, previous, loadError, onReload, onSave, onSaving, mobileIcon }: {
  label: string; items: OrderItem[]; categories?: readonly SortCategory[]; visibleIds?: ReadonlySet<string>; disabled?: boolean; mobileIcon?: boolean
  previous: string[] | null; loadError?: string; onReload: () => void
  onSave: (previous: string[], next: string[]) => Promise<void>; onSaving?: (saving: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const triggerDisabled = disabled || (visibleIds?.size ?? items.length) < 2
  return <Dialog open={open} onOpenChange={(value) => { if (!saving) setOpen(value) }}>
    <DialogTrigger render={mobileIcon ? <AdminIconButton label={label} variant="outline" disabled={triggerDisabled} />
      : <Button type="button" variant="outline" size="touch" disabled={triggerDisabled} />}>
      <ListOrderedIcon data-icon="inline-start" />{mobileIcon ? null : label}
    </DialogTrigger>
    <DialogContent className="max-h-[85dvh] w-[calc(100%-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 sm:max-w-4xl" showCloseButton={!saving}>
      <DialogHeader><DialogTitle>{label}</DialogTitle><DialogDescription>按住即可拖动。手机端拖动四点手柄。轻点手柄可多选，批量拖动以列表中最靠前的已选项定位。</DialogDescription></DialogHeader>
      {open && previous ? <OrderDraft
        label={label} items={items} categories={categories} visibleIds={visibleIds} previous={previous} saving={saving}
        onSaving={(value) => { setSaving(value); onSaving?.(value) }} onReload={onReload} onCancel={() => setOpen(false)}
        onSave={async (previous, order) => { await onSave(previous, order); setOpen(false) }} />
        : loadError ? <AdminNotice title="无法读取排序" error>
          <p>{loadError}</p><Button type="button" variant="outline" size="sm" onClick={onReload}>重新读取</Button>
        </AdminNotice> : <p role="status">正在读取顺序…</p>}
    </DialogContent>
  </Dialog>
}

function OrderDraft({ label, items, categories, visibleIds, previous, saving, onSaving, onReload, onCancel, onSave }: {
  label: string; items: OrderItem[]; categories?: readonly SortCategory[]; visibleIds?: ReadonlySet<string>; previous: string[]; saving: boolean
  onSaving: (saving: boolean) => void; onReload: () => void; onCancel: () => void
  onSave: (previous: string[], order: string[]) => Promise<void>
}) {
  const [initial] = useState(() => {
    const all = orderResources(items, previous)
    const visible = visibleIds ? all.filter(({ id }) => visibleIds.has(id)) : all
    return { all, visible, previous }
  })
  const [draft, setDraft] = useState(initial.visible)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const changed = draft.some(({ id }, index) => id !== initial.visible[index].id)

  async function save() {
    if (!changed || saving || conflict) return
    const ids = new Set(draft.map(({ id }) => id))
    let index = 0
    // A photo reorder within one album only replaces that album's positions in the full list.
    const next = initial.all.map(({ id }) => ids.has(id) ? draft[index++].id : id)
    onSaving(true)
    setError('')
    try { await onSave(initial.previous, next) }
    catch (reason) { setError(errorMessage(reason)); setConflict(reason instanceof AdminError && reason.status === 409) }
    finally { onSaving(false) }
  }

  return <>
    <div className="admin-dialog-scroll p-1" role="region" aria-label="排序内容" tabIndex={0}>
      <SortableList items={draft} itemId={({ id }) => id} itemLabel={({ title }) => title} label={label} disabled={saving || conflict} layout="grid" dragOnPress
        onReorder={setDraft} renderItem={(item, handle) => <div className="flex h-10 items-center gap-1.5 rounded-md bg-muted px-1.5">
          {item.cover ? <span className="size-7 shrink-0 overflow-hidden rounded-sm [&>img]:size-full [&>img]:object-cover">
            <AdminImage src={item.cover} alt="" fallback={<span aria-hidden="true" />} />
          </span> : null}
          <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-tight wrap-anywhere" title={item.title}>{item.title}</span>
          {handle}
        </div>} />
    </div>
    <div className="flex flex-col gap-3">
      {error ? <AdminNotice title="顺序未保存" error>{error}</AdminNotice> : null}
      <DialogFooter className="flex-row flex-wrap justify-end py-3">
        {categories?.length ? <Button type="button" variant="outline" disabled={saving || conflict}
          onClick={() => setDraft((current) => orderByCategories(current, categories))}>自动整理</Button> : null}
        {conflict ? <Button type="button" onClick={onReload}>重新读取</Button> : <Button type="button" disabled={!changed || saving} onClick={() => void save()}>
          {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
          {saving ? '正在保存' : '保存顺序'}
        </Button>}
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>取消</Button>
      </DialogFooter>
    </div>
  </>
}
